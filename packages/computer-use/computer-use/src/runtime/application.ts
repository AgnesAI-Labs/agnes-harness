import { createHash, randomUUID } from 'node:crypto'
import { type createWindowTargets, type NativeChannel, readsPixels } from '@agnes/cua'
import {
  type CuaCapabilities,
  type CuaOperation,
  type CuaResult,
  operationKind,
  routesTo,
} from '@agnes/cua/protocol'
import type { Call } from '@agnes/cua-contract'
import { selectorMatchesCandidate, validateCatalogQuery } from './catalog.js'
import { historyRecorder, type SessionHistory } from './history.js'
import type { MethodDevice } from './method-review.js'
import type { DesktopDevice, SessionScope } from './platform.js'
import type { createVision } from './vision.js'

interface Application {
  systemInput?(): boolean
  scope: SessionScope
  device: DesktopDevice
  owner: Call
  channel: NativeChannel | undefined
  history: SessionHistory
  feedback: ReturnType<DesktopDevice['feedback']> | undefined
  windows: ReturnType<typeof createWindowTargets>
  vision: ReturnType<typeof createVision>
  revision(): number
  current(): boolean
  readable(): boolean
  discovery(imageInput?: boolean): CuaCapabilities
  remember(id: string): void
  onWrite(): void
  park(
    op: CuaOperation<'handoff'>,
    toolUseId: string,
    operationId: string,
    abort: AbortSignal,
  ): Promise<CuaResult<'handoff'>>
}

function check(value: unknown): asserts value {
  if (!value) throw Error('NATIVE_UNAVAILABLE')
}

export function applicationMethods(context: Application): MethodDevice {
  const {
    scope,
    device,
    owner,
    channel,
    history,
    feedback,
    windows,
    vision,
    current,
    readable,
    revision,
    discovery,
  } = context
  const { catalog, candidate } = scope.options
  const { approval, target } = device
  const clipboard = () => current() && approval?.clipboard?.() === true
  let launch = approval?.launch
  function requireLaunch() {
    if (!launch) throw Error('STALE_TARGET')
    check(candidate?.strong && current())
    return launch
  }
  function requireSelection() {
    if (!scope.options.selectionCurrent?.()) throw Error('STALE_TARGET')
  }
  let stopped = candidate?.running === false
  let selectedHandle: string | undefined

  async function applications(op: CuaOperation<'listApps' | 'findApps'>, signal: AbortSignal) {
    check(catalog && readable())
    const rows = await device.catalog(op, signal)
    signal.throwIfAborted()
    check(readable())
    return catalog.apps(rows, op.method === 'findApps' ? op.params.query : null)
  }

  function checkCoordinates(op: CuaOperation) {
    if (
      'windowId' in op.params &&
      ('x' in op.params || 'fromX' in op.params) &&
      op.method !== 'moveWindow' &&
      !('relative' in op.params && op.params.relative)
    )
      if (!op.params.windowId || !vision.delivered(op.params.windowId)) throw Error('STALE_SNAPSHOT')
  }

  return {
    owner,
    target,
    identity: candidate?.identity ?? owner.rootId,
    ...(channel ? { connection: channel.connection } : { discovery }),
    clipboard,
    ...(context.systemInput && { systemInput: context.systemInput }),
    mode: owner.permissionMode,
    selected: !!candidate,
    ...(candidate && { bundle: candidate.bundle }),
    strongIdentity: candidate?.strong === true,
    signedLaunch: !!approval && !!candidate,
    ...(approval && candidate && { presentEdit: approval.releasePresenter }),
    ...(channel && { resolveAction: channel.resolveAction }),
    epoch: owner.cancelEpoch,
    revision,
    current,
    label: candidate?.name ?? 'Computer Use',
    async authorize(op, id, signal) {
      if (op.method === 'getCapabilities') return
      if (routesTo(op, 'catalog')) {
        check(catalog && readable())
        if (op.method === 'findApps') validateCatalogQuery(op.params.query)
        return
      }
      check(approval && candidate && channel && readable())
      if (op.method === 'getApp') {
        check(selectorMatchesCandidate(op.params.selector, candidate))
        requireSelection()
      } else if ('appHandle' in op.params) check(selectedHandle && op.params.appHandle === selectedHandle)
      if (op.method === 'launchApp') requireLaunch()
      if ('windowId' in op.params && op.params.windowId) {
        if (op.method === 'screenshot' || (op.method === 'getState' && !('cursor' in op.params))) {
          const request = { method: 'listWindows', params: { appHandle: op.params.appHandle } } as const
          await windows.refresh(op.params.windowId, async () => {
            const before = revision()
            const rows = await channel.operate(request, randomUUID(), randomUUID(), signal)
            signal.throwIfAborted()
            check(readable() && current() && before === revision())
            return rows
          })
        }
        windows.require(op.params.windowId, op.method)
      } else if (op.method === 'show' || (op.method === 'activate' && target.platform !== 'darwin')) {
        // Resolve an app-only target with a signed read before accepting a write.
        const before = revision()
        const request = { method: 'listWindows', params: { appHandle: op.params.appHandle } } as const
        // Correlate only the review. Each signed operation keeps a distinct
        // permit and operation ID, including the private listWindows read.
        const review =
          op.method === 'show' && target.platform === 'darwin'
            ? { appHandle: op.params.appHandle, toolUseId: id.toolUseId }
            : undefined
        const rows = await channel.operate(request, review?.toolUseId ?? randomUUID(), randomUUID(), signal)
        signal.throwIfAborted()
        check(readable() && before === revision())
        windows.resolve(op.method, rows, review)
        // Only an authenticated empty Mac inventory can propose a separate reopen review.
        if (review && Array.isArray(rows)) return rows.length ? ('existing' as const) : ('empty' as const)
      }
      if (op.method === 'paste') check(clipboard() && (op.params.format ?? 'text') === 'text')
      if (readsPixels(op)) {
        const allow = op.method === 'screenshot' ? vision.allowImage : vision.allowPixelWait
        if (!id.imageInput || !(await allow(id.toolUseId, signal))) throw Error('ACCESS_CANCELLED')
      }
      checkCoordinates(op)
    },
    async invoke(op, id, operationId, signal, send, stage, turnSignal, offerFocus) {
      if (routesTo(op, 'catalog')) return applications(op, signal)
      check(approval && channel && candidate && readable())
      if (op.method === 'handoff') return context.park(op, id.toolUseId, operationId, signal)
      const grantRevision = revision()
      const validate = () => {
        signal.throwIfAborted()
        check(current() && revision() === grantRevision && readable())
      }
      if (op.method === 'getApp') requireSelection()
      if (op.method === 'launchApp' || (op.method === 'getApp' && stopped)) {
        const requestLaunch = requireLaunch()
        launch = undefined
        if (
          !(await requestLaunch(
            createHash('sha256').update(operationId).digest('hex'),
            signal,
            op.method === 'launchApp',
            op.method === 'launchApp' ? id : undefined,
            offerFocus,
          ))
        )
          throw Error('ACCESS_CANCELLED')
        check(current() && revision() === grantRevision)
      }
      const call = { ...owner, toolUseId: id.toolUseId }
      if (op.method === 'paste') check(clipboard())
      const end = () => feedback?.end()
      signal.addEventListener('abort', end, { once: true })
      try {
        if (turnSignal) await feedback?.begin(channel.lease, turnSignal)
        else end()
        validate()
        checkCoordinates(op)
        const write = operationKind(op.method) === 'write'
        if (write || ['screenshot', 'wait'].includes(op.method)) vision.retire()
        const windowId = 'windowId' in op.params ? op.params.windowId : undefined
        const recordWrite =
          write && !['sendKeyEvent', 'toggleMouse', 'paste', 'mouseMove'].includes(op.method)
        const record = historyRecorder(history, channel, {
          owner,
          appIdentity: candidate.app,
          appHandle: selectedHandle,
          windowId: recordWrite || op.method === 'screenshot' ? windowId : undefined,
          toolUseId: id.toolUseId,
          operationId,
          grantRevision,
          signal,
          validate,
        })
        if (recordWrite) await record?.('before')
        const started = performance.now()
        check(send)
        if ('useSystemInput' in op.params && op.params.useSystemInput && !context.systemInput?.())
          throw Error('BLOCKED')
        if (op.method === 'getApp') requireSelection()
        if (readsPixels(op)) {
          check(vision.pixels(call))
          if (op.method === 'screenshot' && !stage) throw Error('IMAGE_DELIVERY_FAILED')
          history.reserve(owner, op.method === 'wait' ? 'wait' : 'screenshot')
        }
        const commit = windows.begin(op, id.toolUseId)
        if (write) context.onWrite()
        const result = await send()
        if (op.method === 'getApp' && 'running' in result) {
          validate()
          check(result.running && (!result.bundleId || result.bundleId === candidate.bundle))
          check(!selectedHandle || selectedHandle === result.appHandle)
          context.remember(result.appHandle)
          selectedHandle = result.appHandle
          stopped = false
        }
        if (
          op.method === 'listWindows' ||
          op.method === 'getState' ||
          (op.method === 'show' && 'dispatched' in result && !result.dispatched)
        )
          validate()
        commit(result)
        // commit validates the full list against this operation's schema.
        if (op.method === 'listWindows') vision.reconcile(result as CuaResult<'listWindows'>)
        if (op.method === 'screenshot' && 'pixelWidth' in result) {
          check(result.windowId === windowId)
          const sameFrame = await vision.publish(result, stage, grantRevision, started, signal)
          await record?.('observation', sameFrame)
        }
        if (recordWrite) await record?.('after')
        if (write || op.method === 'screenshot')
          history.settle(call, operationId, op.method, 'dispatched' in result ? result.dispatched : undefined)
        return result
      } catch (error) {
        if (op.method === 'listWindows') vision.retire()
        end()
        if (error instanceof Error && error.message === 'CLEANUP_FAILED') scope.stop()
        throw error
      } finally {
        signal.removeEventListener('abort', end)
        vision.clearImage()
      }
    },
  }
}
