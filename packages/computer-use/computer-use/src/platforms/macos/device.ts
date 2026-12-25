import { declareCapabilities } from '@agnes/cua'
import { macCapabilities } from '@agnes/cua-macos'
import { readCatalog } from '@agnes/cua-macos/catalog'
import { macProvider, macTarget } from '@agnes/cua-macos/channel'
import { acquireMacDevice } from '@agnes/cua-macos/device'
import { chooseHandoff } from '@agnes/cua-macos/handoff'
import type { MacPayload } from '@agnes/cua-macos/install'
import { validateCatalogQuery } from '../../runtime/catalog.js'
import { desktopFeedback } from '../../runtime/feedback.js'
import type { HandoffViewer } from '../../runtime/handoff-control.js'
import { createSessionHandoffs } from '../../runtime/handoff-store.js'
import { desktopHistoryPorts } from '../../runtime/history-store.js'
import type { DesktopDevice, SessionScope } from '../../runtime/platform.js'
import { macApproval } from './approval.js'
import { createMacHandoffControl } from './handoff-control.js'

const diagnostics = declareCapabilities({
  capabilitySet: 'diagnostics-v1',
  methods: ['getActionSchema'],
  keyboard: [],
  features: [],
  directedScroll: false,
  appLevelAccessibility: false,
  systemInput: [],
})

export async function acquireMacPlatform(
  payload: MacPayload,
  home: string,
  viewer: HandoffViewer | 'session' | undefined,
  scope: SessionScope,
  signal: AbortSignal,
): Promise<DesktopDevice> {
  const { id, op, profile, identity, options } = scope
  if (op.method === 'findApps') validateCatalogQuery(op.params.query)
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
    const device = await acquireMacDevice(
      payload,
      { home, profile },
      signal,
      summary,
      route?.desktopSocket,
      !!catalog,
    )
    release = device.release
    const { verified, inspect } = device
    const capabilities =
      verified.capabilitySet === macCapabilities.capabilitySet ? macCapabilities : diagnostics
    if (capabilities === diagnostics && (!summary || verified.capabilitySet !== diagnostics.capabilitySet))
      throw Error('DEVICE_UNAVAILABLE')
    const approval = candidate ? route : undefined
    return {
      target: macTarget(verified, { device: 'mac', desktop: 'console' }),
      epoch: 'desktopControl' in verified ? verified.desktopControl.controlEpoch : 0,
      capabilities,
      approval,
      inspect() {
        const status = inspect()
        const inputIsolated = typeof status.inputReady === 'boolean' ? !status.inputReady : null
        return {
          capabilities,
          permissions: { accessibility: status.accessibility, screenRecording: status.screen },
          sessionLocked: status.locked,
          inputIsolated,
          // An isolated device can still serve AX reads. Only summaries
          // need this probe because catalog and binding verify their own route.
          ready:
            capabilities !== diagnostics &&
            status.accessibility === true &&
            status.locked === false &&
            (!summary || inputIsolated !== null),
        }
      },
      provider(authority, onExit, onTargetLost) {
        if (!approval) throw Error('PAIRING_REQUIRED')
        return macProvider(
          verified,
          {
            kind: 'desktop',
            approve: approval.approve,
            approvalExpiresAt: id.approvalExpiresAt,
            onExit,
            onTargetLost,
          },
          authority,
        )
      },
      async catalog(request, abort) {
        if (!route || !catalog) throw Error('DESKTOP_UNAVAILABLE')
        return readCatalog(
          verified.app,
          route.desktopSocket,
          request.method,
          abort,
          request.method === 'findApps' ? request.params.query : undefined,
        )
      },
      feedback: (channel) => desktopFeedback(home, channel),
      history: (visible, allowed) =>
        desktopHistoryPorts(
          home,
          visible,
          () => approval?.history?.(),
          allowed,
          () => approval?.historyApp?.(),
        ),
      handoffs: (revision, seq) => createSessionHandoffs(home, revision, Date.now, { org: id.org, seq }),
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
