import { macCapabilities } from '@agnes/cua-macos'
import type { HandoffViewer } from './handoff-control.js'
import { macApproval } from './mac-approval.js'
import { readCatalog } from './mac-catalog.js'
import { macProvider, macTarget } from './mac-channel.js'
import { acquireMacDevice } from './mac-device.js'
import { macFeedback } from './mac-feedback.js'
import { createMacHandoffs } from './mac-handoff.js'
import { chooseHandoff, createMacHandoffControl } from './mac-handoff-control.js'
import { macHistoryPorts } from './mac-history.js'
import type { MacPayload } from './mac-install.js'
import type { DesktopDevice, SessionScope } from './platform.js'

export async function acquireMacPlatform(
  payload: MacPayload,
  home: string,
  viewer: HandoffViewer | 'session' | undefined,
  scope: SessionScope,
  signal: AbortSignal,
): Promise<DesktopDevice> {
  const { id, op, profile, identity, options } = scope
  const { candidate, ensureRunning, catalog } = options
  const summary = op.method === 'getCapabilities'
  const query = candidate?.bundle ?? (op.method === 'findApps' ? (op.params.query ?? '') : '')
  const route = summary
    ? undefined
    : macApproval(home, id, query, identity.integrity, scope.stop, profile, candidate, ensureRunning)
  if (!summary && !route) throw Error('DESKTOP_UNAVAILABLE')

  let release: (() => void) | undefined
  function dispose() {
    try {
      route?.close()
    } finally {
      release?.()
    }
  }
  try {
    const device = await acquireMacDevice(payload, signal, summary, route?.desktopSocket, !!catalog)
    release = device.release
    const { verified, inspect } = device
    const approval = candidate ? route : undefined
    return {
      target: macTarget(verified, { device: 'mac', desktop: 'console' }),
      epoch: 'desktopControl' in verified ? verified.desktopControl.controlEpoch : 0,
      capabilities: macCapabilities,
      approval,
      inspect() {
        const status = inspect()
        const inputIsolated = typeof status.inputReady === 'boolean' ? !status.inputReady : null
        return {
          capabilities: macCapabilities,
          permissions: { accessibility: status.accessibility, screenRecording: status.screen },
          sessionLocked: status.locked,
          inputIsolated,
          // An isolated device can still serve AX reads. Only summaries
          // need this probe because catalog and binding verify their own route.
          ready:
            status.accessibility === true && status.locked === false && (!summary || inputIsolated !== null),
        }
      },
      provider(authority, onExit) {
        if (!approval) throw Error('PAIRING_REQUIRED')
        return macProvider(
          verified,
          { kind: 'desktop', approve: approval.approve, approvalExpiresAt: id.approvalExpiresAt, onExit },
          authority,
        )
      },
      async catalog(query, abort) {
        if (!route || !catalog) throw Error('DESKTOP_UNAVAILABLE')
        const term = query?.trim()
        return readCatalog(verified.app, route.desktopSocket, term ? 'findApps' : 'listApps', abort, term)
      },
      feedback: (channel) => macFeedback(home, channel),
      history: (visible, allowed) =>
        macHistoryPorts(
          home,
          visible,
          () => approval?.history?.(),
          allowed,
          () => approval?.historyApp?.(),
        ),
      handoffs: (revision, seq) => createMacHandoffs(home, revision, Date.now, { org: id.org, seq }),
      control(toolUseId, retired, readable) {
        if (!approval || !candidate) throw Error('STALE_HANDOFF')
        return {
          viewer: viewer === 'session' ? approval.handoffViewer : viewer,
          ...createMacHandoffControl({
            home,
            id,
            integrity: identity.integrity,
            candidate,
            toolUseId,
            verified,
            retired,
            readable,
            handoffCurrent: approval.handoffCurrent,
            choose: (h, abort) => chooseHandoff(verified.app, inspect, h, abort),
          }),
        }
      },
      release: dispose,
    }
  } catch (error) {
    dispose()
    throw error
  }
}
