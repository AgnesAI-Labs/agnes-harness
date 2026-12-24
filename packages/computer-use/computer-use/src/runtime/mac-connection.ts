import { createHash, randomUUID } from 'node:crypto'
import { digest, localMethods, summarizeCapabilities } from '@agnes/cua'
import { type CuaOperation, operationKind } from '@agnes/cua/protocol'
import type { Call } from '@agnes/cua-contract'
import { macCapabilities } from '@agnes/cua-macos'
import type { ActionReviewCall, ActionReviewPort } from '@agnes/extension-api/action-review'
import { macApproval } from './mac-approval.js'
import { readCatalog } from './mac-catalog.js'
import { openMacChannel } from './mac-channel.js'
import { acquireMacDevice } from './mac-device.js'
import { macFeedback } from './mac-feedback.js'
import { createMacHandoffs } from './mac-handoff.js'
import { chooseHandoff, type HandoffViewer, parkMacSession, waitForMacExit } from './mac-handoff-control.js'
import { handoffReferences } from './mac-handoff-recheck.js'
import { macHistoryPorts, samePrincipal } from './mac-history.js'
import type { MacPayload } from './mac-install.js'
import type { MethodDevice } from './mac-method-review.js'
import type { BindingOptions } from './mac-owners.js'
import { macVision } from './mac-vision.js'

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('NATIVE_UNAVAILABLE')
}
type Scope = {
  report: Parameters<ActionReviewPort['prepare']>[4]
  options: BindingOptions
  payload: MacPayload
  profile: string
  identity: Pick<ActionReviewPort, 'generation' | 'instanceId' | 'integrity'>
  id: ActionReviewCall
  home: string
  query: string
  summary: boolean
  viewer: HandoffViewer | 'session' | undefined
  current(): boolean
  stop(): void
}

export async function connect(scope: Scope, signal: AbortSignal) {
  const { id, profile, identity } = scope
  const { generation } = identity
  const { catalog, candidate, ensureRunning } = scope.options
  const route = scope.summary
    ? undefined
    : macApproval(
        scope.home,
        id,
        scope.query,
        identity.integrity,
        scope.stop,
        profile,
        candidate,
        ensureRunning,
      )
  const desktop = candidate ? route : undefined
  if (!scope.summary && !route) throw Error('DESKTOP_UNAVAILABLE')
  const { verified, release, inspect } = await acquireMacDevice(
    scope.payload,
    signal,
    scope.summary,
    route?.desktopSocket,
    !!catalog,
  )
  const stamp = 'desktopControl' in verified ? verified.desktopControl : undefined
  const owner: Call = {
    actor: id.actor,
    session: id.session,
    lane: id.lane,
    profile,
    generation,
    definitionFingerprint: id.definitionFingerprint,
    device: 'mac',
    desktop: 'console',
    rootId: randomUUID(),
    toolUseId: id.toolUseId,
    cancelEpoch: stamp?.controlEpoch ?? 0,
    permissionMode: desktop?.mode ?? 'step',
  }
  let live = true
  const app = candidate?.app
  const current = () => live && scope.current() && (!route || !!catalog || route.current())
  const allowed = (value: string) => current() && app === value
  let stopped = candidate?.running === false
  const strong = candidate?.strong === true
  const canLaunch = (value: string) => !!desktop && strong && allowed(value)
  const clipboard = () => !!desktop && current() && desktop.clipboard?.() === true
  let handoffSource: { tool: string; seq: number } | undefined
  let handoffs: ReturnType<typeof createMacHandoffs> | undefined
  function store() {
    check(desktop && current())
    handoffs ??= createMacHandoffs(
      scope.home,
      (_, identity) => (allowed(identity) ? revision() : 0),
      Date.now,
      {
        org: id.org,
        seq: (tool) => (handoffSource?.tool === tool ? handoffSource.seq : undefined),
      },
    )
    return handoffs
  }
  const history = macHistoryPorts(
    scope.home,
    (p) => current() && !!desktop && samePrincipal(p, owner),
    () => desktop?.history?.(),
    allowed,
    () => desktop?.historyApp?.(),
  )
  function readable() {
    if (!current()) return false
    const state = inspect()
    return state.accessibility && state.screen && !state.locked
  }
  const revision = () => desktop?.grantRevision?.() ?? 1
  const vision = macVision(desktop, current, readable, revision)
  const discovery = handoffReferences()
  let channel: Awaited<ReturnType<typeof openMacChannel>> | undefined
  try {
    let confirmExit!: () => void
    const exited = new Promise<void>((resolve) => {
      confirmExit = resolve
    })
    let inputAttempted = false
    let parking: ReturnType<typeof parkMacSession> | undefined
    const parked = new AbortController()
    let disposing = false
    const onExit = () => {
      confirmExit()
      if (!parking || !disposing) {
        live = false
        scope.stop()
      }
    }
    if (candidate) {
      check(desktop)
      await desktop.preflight(signal, async () => {
        await scope.report?.('waiting', candidate.name, !candidate.running && ensureRunning)
      })
      await scope.report?.('verifying', candidate.name, !candidate.running && ensureRunning)
    }
    if (candidate && desktop) {
      channel = await openMacChannel(
        verified,
        {
          kind: 'desktop',
          approve: desktop.approve,
          approvalExpiresAt: id.approvalExpiresAt,
          onExit,
        },
        owner,
        signal,
        () => current() && readable(),
        revision,
      )
      discovery.remember(candidate.app)
    }
    const feedback = channel && macFeedback(scope.home, channel)
    type WindowScope = 'metadata' | 'displayed' | 'window'
    let knownWindows = new Map<string, WindowScope>()
    const windowScope = (row: { metadataOnly?: boolean; displayedOnSpace?: boolean }): WindowScope =>
      !row.metadataOnly ? 'window' : row.displayedOnSpace ? 'displayed' : 'metadata'
    let selectedHandle: string | undefined
    // Device information and the user handoff stay local to the Desktop
    // connection. Only methods on a selected application reach the AX worker.
    function capabilities(imageInput: boolean | undefined) {
      const status = inspect()
      // The current paired worker requires both grants even for AX. Keep the
      // actual permission bits visible when only diagnostics are possible.
      const ready = status.accessibility && status.screen && status.locked === false
      const vision = imageInput === true
      return summarizeCapabilities(
        macCapabilities,
        {
          capabilities: macCapabilities,
          permissions: { accessibility: status.accessibility, screenRecording: status.screen },
          sessionLocked: status.locked,
          inputIsolated: !status.inputReady,
        },
        {
          platform: 'darwin',
          locked: status.locked,
          view: vision ? 'vision' : 'text',
          readModes: vision ? ['ax', 'vision', 'readPixels', 'publishModel'] : ['ax'],
          destinations: ['model'],
          admitted: ready ? [...localMethods, ...macCapabilities.methods] : ['getCapabilities'],
          allowClipboard: true,
          allowSystemInput: false,
          maxWay: 'focus',
        },
      )
    }
    async function applications(query: string | null, signal: AbortSignal) {
      check(catalog && route && readable())
      const term = query?.trim()
      const rows = await readCatalog(
        verified.app,
        route.desktopSocket,
        term ? 'findApps' : 'listApps',
        signal,
        term,
      )
      check(current() && readable())
      return catalog.apps(rows, query)
    }
    async function handoff(
      op: Extract<CuaOperation, { method: 'handoff' }>,
      toolUseId: string,
      operationId: string,
      signal: AbortSignal,
    ) {
      feedback?.end()
      const { windowId, reason } = op.params
      check(app && knownWindows.has(windowId))
      const { handoffId } = await store().park(
        { ...owner, toolUseId },
        {
          id: randomUUID(),
          owner: { actor: owner.actor, session: owner.session, lane: owner.lane, profile, generation },
          operationId,
          appIdentity: app,
          targetDigest: digest(windowId),
          continuationRef: randomUUID(),
          reason,
          expiresAt: new Date(Date.now() + 1800000).toISOString(),
          cancelEpoch: owner.cancelEpoch,
          revision: 1,
          state: 'waiting_for_user',
        },
        signal,
      )
      return { handoffId, state: 'waiting_for_user' }
    }
    const methods: MethodDevice = {
      mode: owner.permissionMode,
      selected: !!candidate,
      epoch: owner.cancelEpoch,
      revision,
      current,
      label: candidate?.name ?? 'Computer Use',
      async authorize(op, id, signal) {
        if (op.method === 'getCapabilities') return
        if (op.method === 'listApps' || op.method === 'findApps') {
          check(catalog && route && readable())
          return
        }
        check(desktop && candidate && channel && current() && readable())
        if (op.method === 'getApp') check(op.params.selector === candidate.app)
        else if (op.method === 'launchApp')
          check(selectedHandle && op.params.appHandle === selectedHandle && canLaunch(candidate.app))
        else if ('appHandle' in op.params) check(selectedHandle && op.params.appHandle === selectedHandle)
        if ('windowId' in op.params && op.params.windowId) {
          const scope = knownWindows.get(op.params.windowId)
          if (!scope) throw Error('STALE_TARGET')
          if (
            scope !== 'window' &&
            op.method !== 'getState' &&
            !(scope === 'displayed' && op.method === 'show')
          )
            throw Error('WINDOW_NOT_EXPOSED')
        } else if (op.method === 'show' || op.method === 'activate') {
          // Resolve an app-only request while refusal is still a preparation result.
          // This is a signed read on the selected lease, never a trial write.
          const rows = await channel.operate(
            { method: 'listWindows', params: { appHandle: op.params.appHandle } },
            randomUUID(),
            randomUUID(),
            signal,
          )
          check(Array.isArray(rows) && current() && readable())
          const found = new Map<string, WindowScope>()
          for (const row of rows) {
            check(typeof row === 'object' && 'windowId' in row)
            found.set(row.windowId, windowScope(row))
          }
          const scopes = new Set(found.values())
          if (!(op.method === 'show' && scopes.has('displayed'))) {
            if (scopes.has('metadata') || scopes.has('displayed')) throw Error('WINDOW_NOT_EXPOSED')
            if (found.size > 1 || (op.method === 'activate' && !found.size)) throw Error('AMBIGUOUS')
          }
          knownWindows = found
        }
        if (op.method === 'paste') check(clipboard() && (op.params.format ?? 'text') === 'text')
        if (op.method === 'screenshot') {
          feedback?.end()
          if (!id.imageInput || !(await vision.allowImage(id.toolUseId, signal)))
            throw Error('ACCESS_CANCELLED')
        } else if (
          op.method === 'wait' &&
          (op.params.condition === 'pixels' ||
            (op.params.condition === 'stable' && op.params.source === 'pixels'))
        ) {
          feedback?.end()
          if (!id.imageInput || !(await vision.allowPixelWait(id.toolUseId, signal)))
            throw Error('ACCESS_CANCELLED')
        }
        if (
          'windowId' in op.params &&
          ('x' in op.params || 'fromX' in op.params) &&
          op.method !== 'moveWindow' &&
          !('relative' in op.params && op.params.relative)
        )
          check(op.params.windowId && vision.delivered(op.params.windowId))
      },
      async invoke(op, id, operationId, signal, stage, turnSignal) {
        if (op.method === 'getCapabilities') return capabilities(id.imageInput)
        if (op.method === 'listApps') return applications(null, signal)
        if (op.method === 'findApps') return applications(op.params.query, signal)
        check(desktop && channel && candidate && current() && readable())
        if (op.method === 'handoff') return handoff(op, id.toolUseId, operationId, signal)
        const grantRevision = revision()
        if (op.method === 'launchApp' || (op.method === 'getApp' && stopped)) {
          check(canLaunch(candidate.app))
          if (
            !(await desktop.launch(
              createHash('sha256').update(operationId).digest('hex'),
              signal,
              op.method === 'launchApp',
              op.method === 'launchApp' ? id : undefined,
            ))
          )
            throw Error('ACCESS_CANCELLED')
          check(current() && revision() === grantRevision)
        }
        if (op.method === 'screenshot') {
          check(stage && vision.pixels({ ...owner, toolUseId: id.toolUseId }))
          history.reserve(owner)
        }
        if (
          op.method === 'wait' &&
          (op.params.condition === 'pixels' ||
            (op.params.condition === 'stable' && op.params.source === 'pixels'))
        ) {
          check(vision.pixels({ ...owner, toolUseId: id.toolUseId }))
          // The Helper may sample twice, even on timeout.
          history.reserve(owner)
          history.reserve(owner)
        }
        if (op.method === 'paste') check(clipboard())
        const session = channel
        const end = () => feedback?.end()
        signal.addEventListener('abort', end, { once: true })
        try {
          if (turnSignal) await feedback?.begin(session.lease, turnSignal)
          else end()
          signal.throwIfAborted()
          check(current() && revision() === grantRevision && readable())
          if (
            'windowId' in op.params &&
            ('x' in op.params || 'fromX' in op.params) &&
            op.method !== 'moveWindow' &&
            !('relative' in op.params && op.params.relative)
          )
            check(op.params.windowId && vision.delivered(op.params.windowId))
          if (
            operationKind(op.method) === 'write' ||
            ['getState', 'listWindows', 'screenshot', 'wait'].includes(op.method)
          )
            vision.retire()
          const priorWindows = knownWindows
          if (
            [
              'activate',
              'show',
              'launchApp',
              'moveWindow',
              'resizeWindow',
              'restoreWindow',
              'minimizeWindow',
              'closeWindow',
            ].includes(op.method)
          )
            knownWindows = new Map()
          const windowId = 'windowId' in op.params ? op.params.windowId : undefined
          const record = async (phase: 'before' | 'after' | 'observation') => {
            if (!windowId || !selectedHandle || !app || !history.current(owner)) return
            const appHandle = selectedHandle
            const validate = () => check(current() && readable() && revision() === grantRevision)
            const observation = randomUUID()
            try {
              await history.record(
                owner,
                {
                  appIdentity: app,
                  toolUseId: id.toolUseId,
                  operationId,
                  phase,
                  observation,
                  ...(phase !== 'observation' ? { actionId: operationId } : {}),
                  targetDigest: digest({ appHandle, windowId }),
                  geometryRevision: 1,
                  grantRevision,
                  controlEpoch: owner.cancelEpoch,
                },
                async (consent) => {
                  consent()
                  history.reserve(owner, true)
                  const frame = await session.operate(
                    { method: 'screenshot', params: { appHandle, windowId } },
                    observation,
                    randomUUID(),
                    signal,
                    'history',
                  )
                  consent()
                  check(
                    'pixelWidth' in frame &&
                      frame.mimeType === 'image/png' &&
                      Math.max(frame.pixelWidth, frame.pixelHeight) <= 320,
                  )
                  return Buffer.from(frame.data, 'base64')
                },
                signal,
                validate,
              )
            } catch (error) {
              if (error instanceof Error && error.message === 'CLEANUP_FAILED') throw error
              // History is optional. Losing it can never cause another write.
            }
            signal.throwIfAborted()
            validate()
          }
          const recordWrite =
            operationKind(op.method) === 'write' &&
            !['sendKeyEvent', 'toggleMouse', 'paste', 'mouseMove'].includes(op.method)
          if (recordWrite) await record('before')
          const started = performance.now()
          if (operationKind(op.method) === 'write') inputAttempted = true
          const result = await session.operate(op, id.toolUseId, operationId, signal)
          if (op.method === 'getApp' && 'running' in result) {
            check(result.running && (!result.bundleId || result.bundleId === candidate.bundle))
            check(!selectedHandle || selectedHandle === result.appHandle)
            discovery.remember(result.appHandle)
            selectedHandle = result.appHandle
            stopped = false
          }
          // An app-scoped show may discover an already visible window.
          // A dispatched restore invalidates its old identity and needs a fresh list.
          if (
            op.method === 'show' &&
            'dispatched' in result &&
            !result.dispatched &&
            'windowId' in result &&
            result.windowId
          ) {
            signal.throwIfAborted()
            check(session === channel && current() && revision() === grantRevision && readable())
            check(!windowId || windowId === result.windowId)
            discovery.remember(result.windowId)
            const scope = priorWindows.get(result.windowId)
            check(scope && scope !== 'metadata')
            knownWindows.set(result.windowId, scope)
          }
          if (op.method === 'listWindows' || op.method === 'getState') {
            // A targeted state may omit siblings. Only a complete enumeration replaces scope.
            signal.throwIfAborted()
            check(session === channel && current() && revision() === grantRevision && readable())
            const next = new Map(windowId ? knownWindows : undefined)
            const rows = Array.isArray(result) ? result : 'windows' in result ? result.windows : []
            for (const row of rows) {
              check(typeof row === 'object' && 'windowId' in row)
              discovery.remember(row.windowId)
              next.set(row.windowId, windowScope(row))
            }
            knownWindows = next
          }
          if (op.method === 'screenshot' && 'pixelWidth' in result) {
            await vision.publish(result, stage, grantRevision, started, signal)
          }
          if (recordWrite) await record('after')
          if (op.method === 'screenshot') await record('observation')
          if (operationKind(op.method) === 'write' || op.method === 'screenshot')
            history.settle(
              { ...owner, toolUseId: id.toolUseId },
              operationId,
              op.method,
              'dispatched' in result ? result.dispatched : undefined,
            )
          return result
        } catch (error) {
          end()
          if (error instanceof Error && error.message === 'CLEANUP_FAILED') scope.stop()
          throw error
        } finally {
          vision.clearImage()
        }
      },
    }
    return {
      methods,
      summary: scope.summary || !!catalog,
      describe(call: ActionReviewCall, seq: number) {
        handoffSource = { tool: call.toolUseId, seq }
      },
      parked: () => !!parking,
      async handoff(key: string, toolUseId: string, signal: AbortSignal) {
        check(desktop && channel && app && candidate)
        const session = channel
        const retired = { lease: session.lease, has: discovery.has }
        const db = store()
        feedback?.end()
        knownWindows.clear()
        vision.retire()
        handoffSource = undefined
        parking = parkMacSession(db, owner, key, AbortSignal.any([signal, parked.signal]), {
          candidate,
          retired,
          exited,
          viewer: scope.viewer === 'session' ? desktop.handoffViewer : scope.viewer,
          toolUseId,
          release: async () => {
            disposing = true
            await session.close()
          },
          home: scope.home,
          id,
          integrity: identity.integrity,
          verified,
          readable,
          choose: (record, s) => chooseHandoff(verified.app, inspect, record, s),
          handoffCurrent: desktop.handoffCurrent,
          confirm: desktop.confirm,
        })
        return parking
      },
      owns: (next: ActionReviewCall) =>
        next.session === id.session &&
        next.lane === id.lane &&
        next.actor === id.actor &&
        next.org === id.org &&
        next.definitionFingerprint === id.definitionFingerprint,
      async close() {
        feedback?.end()
        live = false
        parked.abort()
        await parking?.catch(() => undefined)
        vision.clearImage()
        vision.retire()
        handoffs?.close()
        try {
          await channel?.close()
        } catch (error) {
          if (inputAttempted || !(error instanceof Error) || error.message !== 'CLEANUP_FAILED') throw error
          await waitForMacExit(exited, 1000, error)
        } finally {
          route?.close()
          history.close()
          release()
        }
      },
    }
  } catch (error) {
    await channel?.close()
    route?.close()
    history.close()
    release()
    throw error
  }
}
