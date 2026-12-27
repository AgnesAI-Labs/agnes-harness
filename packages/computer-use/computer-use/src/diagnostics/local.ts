import { randomUUID } from 'node:crypto'
import type { CuaOperation } from '@agnes/cua/protocol'
import { macTarget, openMacChannel } from '@agnes/cua-macos/channel'
import { acquireMacDevice } from '@agnes/cua-macos/device'
import type { MacPayload } from '@agnes/cua-macos/install'
import type { ActionReviewCall } from '@agnes/extension-api/action-review'
import { macApproval } from '../platforms/macos/approval.js'
import type { MethodDevice } from '../runtime/method-review.js'
import { sampleReview } from './sample.js'

// A debug CLI connection has no Desktop application catalog. The native picker
// or sample bootstrap selects exactly one process before opening the lease.
export async function connectLocal(
  payload: MacPayload,
  profile: string,
  home: string,
  integrity: string,
  id: ActionReviewCall,
  first: CuaOperation,
  current: () => boolean,
  stop: () => void,
  signal: AbortSignal,
) {
  if (
    payload.channel === 'release' ||
    payload.channel === 'local' ||
    (first.method !== 'findApps' && first.method !== 'listApps')
  )
    throw Error('PAIRING_REQUIRED')
  const sample = first.method === 'findApps' && first.params.query === 'AGH Computer Use'
  const route = sample ? macApproval(home, id, 'AGH Computer Use', integrity, stop) : undefined
  const { verified, inspect, release } = await acquireMacDevice(payload, { home, profile }, signal)
  let live = true
  const onExit = () => {
    if (live) {
      live = false
      stop()
    }
  }
  const valid = () => live && current() && (!route || route.current())
  const readable = () => {
    if (!valid()) return false
    const p = inspect()
    return p.accessibility === true && p.screen === true && p.locked === false
  }
  const epoch = 'desktopControl' in verified ? verified.desktopControl.controlEpoch : 0
  let active: Awaited<ReturnType<typeof openMacChannel>> | undefined
  try {
    const review = await route?.watchSample(signal)
    const channel = await openMacChannel(
      verified,
      sample ? { kind: 'sample', onExit, ...(review ? { review } : {}) } : { kind: 'model', onExit },
      {
        actor: id.actor,
        session: id.session,
        lane: id.lane,
        generation: id.generation,
        profile,
        definitionFingerprint: id.definitionFingerprint,
        device: 'mac',
        desktop: 'console',
        rootId: randomUUID(),
        toolUseId: id.toolUseId,
        cancelEpoch: epoch,
        permissionMode: 'step',
      },
      signal,
      readable,
      () => 1,
    )
    active = channel
    const selector = 'selected'
    const app = await channel.operate(
      { method: 'getApp', params: { selector } },
      id.toolUseId,
      randomUUID(),
      signal,
    )
    if (!('running' in app) || !app.running) throw Error('PAIRING_REQUIRED')
    const methods: MethodDevice = {
      owner: channel.owner,
      target: macTarget(verified, channel.owner),
      identity: app.appHandle,
      connection: channel.connection,
      mode: 'step',
      ...(route ? { sample: sampleReview(route) } : {}),
      epoch,
      revision: () => 1,
      current: valid,
      label: app.name,
      selected: true,
      async authorize(op) {
        if (!readable()) throw Error('PERMISSION_REQUIRED')
        if (op.method === 'listApps' || op.method === 'findApps') return
        if (op.method === 'getApp' && op.params.selector === selector) return
        if (!('appHandle' in op.params) || op.params.appHandle !== app.appHandle) throw Error('STALE_TARGET')
        if (route && (op.method === 'click' || op.method === 'performAction')) return
        if (!['listWindows', 'getState', 'invoke', 'selectText', 'typeText', 'setValue'].includes(op.method))
          throw Error('BLOCKED')
      },
      async invoke(op, _call, _operationId, _abort, send) {
        if (op.method === 'listApps' || op.method === 'findApps') {
          if (!readable()) throw Error('PERMISSION_REQUIRED')
          const query = op.method === 'findApps' ? op.params.query?.trim().toLowerCase() : undefined
          if (
            query &&
            ![app.name, app.bundleId, sample ? 'AGH Computer Use' : undefined].some((v) =>
              v?.toLowerCase().includes(query),
            )
          )
            return []
          return [{ id: selector, identity: app.bundleId ?? null, isRunning: true, displayName: app.name }]
        }
        if (!send) throw Error('STALE_REVIEW')
        return send()
      },
    }
    return {
      methods,
      summary: false,
      parked: () => false,
      owns: (next: ActionReviewCall) =>
        next.session === id.session &&
        next.org === id.org &&
        next.actor === id.actor &&
        next.lane === id.lane &&
        next.definitionFingerprint === id.definitionFingerprint,
      async close() {
        live = false
        try {
          await channel.close()
        } finally {
          route?.close()
          release()
        }
      },
    }
  } catch (error) {
    live = false
    try {
      route?.close()
      await active?.close()
    } finally {
      release()
    }
    throw error
  }
}
