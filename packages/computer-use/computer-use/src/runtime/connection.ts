import { randomUUID } from 'node:crypto'
import {
  createWindowTargets,
  desktopVerified,
  digest,
  localMethods,
  type NativeChannel,
  openNativeChannel,
  summarizeCapabilities,
} from '@agnes/cua'
import type { Call } from '@agnes/cua-contract'
import { applicationMethods } from './application.js'
import { desktopBackend } from './execution.js'
import { handoffReferences, parkSession, waitForExit } from './handoff-control.js'
import { type SessionHistory, samePrincipal } from './history.js'
import { interactionScope } from './method-review.js'
import type {
  DesktopPlatform,
  DesktopSession,
  DesktopStatus,
  SessionHandoffs,
  SessionScope,
} from './platform.js'
import { createVision } from './vision.js'

export async function connectDesktop(
  platform: DesktopPlatform,
  scope: SessionScope,
  signal: AbortSignal,
): Promise<DesktopSession> {
  signal.throwIfAborted()
  desktopBackend(platform.platform)
  const device = await platform.acquire(scope, signal)
  let channel: NativeChannel | undefined
  let history: SessionHistory | undefined
  let handoffs: SessionHandoffs | undefined
  let live = true
  function release() {
    try {
      handoffs?.close()
    } finally {
      try {
        history?.close()
      } finally {
        device.release()
      }
    }
  }

  try {
    signal.throwIfAborted()
    const { target, capabilities, approval } = device
    if (target.platform !== platform.platform) throw Error('UNSUPPORTED_PLATFORM')
    const { id, profile, identity, options } = scope
    const { candidate, catalog, ensureRunning } = options
    const diagnostics = capabilities.capabilitySet === 'diagnostics-v1'
    if (
      !scope.current() ||
      (diagnostics && (scope.op.method !== 'getCapabilities' || candidate || catalog || approval))
    )
      throw Error('DEVICE_UNAVAILABLE')
    const owner: Call = {
      actor: id.actor,
      session: id.session,
      lane: id.lane,
      profile,
      generation: identity.generation,
      definitionFingerprint: id.definitionFingerprint,
      device: target.device,
      desktop: target.desktop,
      rootId: randomUUID(),
      toolUseId: id.toolUseId,
      cancelEpoch: device.epoch,
      permissionMode: approval?.mode ?? 'step',
    }
    const current = () => live && scope.current() && (!approval || approval.current())
    const allowed = (app: string) => current() && candidate?.app === app
    const revision = () => approval?.grantRevision?.() ?? 1
    const ready = (s: DesktopStatus) =>
      s.ready &&
      s.sessionLocked === false &&
      s.permissions.accessibility === true &&
      desktopVerified(target.platform, s)
    function requireReadable() {
      const status = device.inspect()
      if (status.sessionLocked === true) throw Error('SESSION_LOCKED')
      if (status.permissions.accessibility === false) throw Error('PERMISSION_REQUIRED')
      if (!ready(status)) throw Error('DEVICE_UNAVAILABLE')
      return true
    }
    const readable = () => current() && requireReadable()
    function discovery(imageInput?: boolean) {
      const status = device.inspect()
      // A transport failure is not a smaller platform declaration. Let the
      // shared projection handle confirmed locks and missing permissions.
      if (
        !diagnostics &&
        !status.ready &&
        status.sessionLocked !== true &&
        status.permissions.accessibility !== false
      )
        throw Error('DESKTOP_UNAVAILABLE')
      const { isolated, task } = options.reviewScope
      const limits = task?.limits
      const rules = platform.actionCatalog?.(identity.integrity)
      return summarizeCapabilities(
        capabilities,
        isolated ? { ...status, inputIsolated: true } : status,
        {
          platform: target.platform,
          locked: false,
          view: imageInput ? 'vision' : 'text',
          readModes: imageInput ? ['ax', 'vision', 'readPixels', 'publishModel'] : ['ax'],
          destinations: ['model'],
          admitted: catalog
            ? [scope.op.method]
            : diagnostics
              ? ['getCapabilities', 'getActionSchema']
              : [...localMethods, ...capabilities.methods],
          ...interactionScope(limits),
          ...(platform.systemInput?.() && !limits?.maxWay
            ? { allowSystemInput: true, maxWay: 'system_input', c10: capabilities.systemInput }
            : { allowSystemInput: false }),
        },
        rules?.providerBuild === identity.integrity ? rules : undefined,
      )
    }

    const references = handoffReferences()
    const windows = createWindowTargets(
      references.remember,
      target.platform === 'darwin'
        ? { platform: target.platform, statePages: capabilities.features.includes('statePages') }
        : undefined,
    )
    // Pixel consent, delivery and history must remain revocable independently
    // of the AX session, including while a frame is being staged.
    function pixelsReadable() {
      if (!current()) return false
      const status = device.inspect()
      return ready(status) && status.permissions.screenRecording === true
    }
    const vision = createVision(approval, current, pixelsReadable, revision, target.platform)
    const parked = new AbortController()
    let parking: ReturnType<typeof parkSession> | undefined
    let inputAttempted = false
    let retiring = false
    let confirmExit!: () => void
    const exited = new Promise<void>((resolve) => {
      confirmExit = resolve
    })
    function onTargetLost() {
      if (live && !retiring) {
        live = false
        options.retireSelection?.()
        scope.stop()
      }
    }

    function onExit() {
      confirmExit()
      onTargetLost()
    }

    if (candidate) {
      if (!approval) throw Error('DESKTOP_UNAVAILABLE')
      if (!options.selectionCurrent?.()) throw Error('STALE_TARGET')
      // Refuse an ineligible desktop before prompting the user or opening a native lease.
      requireReadable()
      await approval.preflight(signal, async () => {
        await scope.report?.('waiting', candidate.name, !candidate.running && ensureRunning)
      })
      await scope.report?.('verifying', candidate.name, !candidate.running && ensureRunning)
      signal.throwIfAborted()
      if (!scope.current() || !options.selectionCurrent()) throw Error('STALE_TARGET')
      channel = await openNativeChannel(
        {
          owner,
          current,
          deviceReady: requireReadable,
          revision,
          target,
          capabilities,
          provider: (authority) => device.provider(authority, onExit, onTargetLost),
        },
        signal,
      )
      references.remember(candidate.app)
    }

    const feedback = channel && device.feedback(channel)
    history = device.history((p) => !!approval && samePrincipal(p, owner) && pixelsReadable(), allowed)
    let source: { tool: string; seq: number } | undefined
    function store() {
      if (!approval || !current()) throw Error('STALE_HANDOFF')
      handoffs ??= device.handoffs(
        (_, app) => (allowed(app) ? revision() : 0),
        (tool) => (source?.tool === tool ? source.seq : undefined),
      )
      return handoffs
    }
    const methods = applicationMethods({
      ...(platform.systemInput && { systemInput: platform.systemInput }),
      scope,
      device,
      owner,
      channel,
      history,
      feedback,
      windows,
      vision,
      revision,
      current,
      readable,
      discovery,
      remember: references.remember,
      onWrite() {
        inputAttempted = true
      },
      async park(op, toolUseId, operationId, abort) {
        const { windowId, reason } = op.params
        if (!candidate || !windows.has(windowId)) throw Error('STALE_TARGET')
        feedback?.end()
        const { handoffId } = await store().park(
          { ...owner, toolUseId },
          {
            id: randomUUID(),
            owner: {
              actor: owner.actor,
              session: owner.session,
              lane: owner.lane,
              profile,
              generation: owner.generation,
            },
            operationId,
            appIdentity: candidate.app,
            targetDigest: digest(windowId),
            continuationRef: randomUUID(),
            reason,
            expiresAt: new Date(Date.now() + 1800000).toISOString(),
            cancelEpoch: owner.cancelEpoch,
            revision: 1,
            state: 'waiting_for_user',
          },
          abort,
        )
        return { handoffId, state: 'waiting_for_user' }
      },
    })
    let closing: Promise<void> | undefined
    async function close() {
      live = false
      parked.abort()
      try {
        feedback?.end()
        await parking?.catch(() => undefined)
        windows.clear()
        vision.clearImage()
        vision.retire()
        try {
          await channel?.close()
        } catch (error) {
          if (inputAttempted || !(error instanceof Error) || error.message !== 'CLEANUP_FAILED') throw error
          await waitForExit(exited, 1000, error)
        }
      } finally {
        release()
      }
    }
    return {
      methods,
      summary: scope.op.method === 'getCapabilities' || !!catalog,
      describe(call, seq) {
        source = { tool: call.toolUseId, seq }
      },
      parked: () => !!parking,
      async handoff(key, toolUseId, abort) {
        if (!approval || !channel || !candidate || parking || source?.tool !== toolUseId)
          throw Error('STALE_HANDOFF')
        const session = channel
        const db = store()
        const control = device.control(toolUseId, { lease: session.lease, has: references.has }, readable)
        feedback?.end()
        windows.clear()
        vision.retire()
        source = undefined
        parking = parkSession(db, owner, key, AbortSignal.any([abort, parked.signal]), {
          ...control,
          org: id.org,
          appIdentity: candidate.app,
          toolUseId,
          exited,
          confirm: approval.confirm,
          release: async () => {
            retiring = true
            await session.close()
          },
        })
        return parking
      },
      owns: (next) =>
        next.session === id.session &&
        next.lane === id.lane &&
        next.actor === id.actor &&
        next.org === id.org &&
        next.definitionFingerprint === id.definitionFingerprint,
      close: () => (closing ??= close()),
    }
  } catch (error) {
    live = false
    try {
      await channel?.close()
    } finally {
      release()
    }
    throw error
  }
}
