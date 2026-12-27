import type { LifecycleView, SystemPermission } from '@agnes/cua-contract/lifecycle'
import type { ClientContext } from '@agnes/web-client'
import { useSyncExternalStore } from 'react'

export function object(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  )
}
export function text(value: unknown, limit = 128): value is string {
  return (
    typeof value === 'string' && value.length <= limit && value.trim().length > 0 && !/\p{C}/u.test(value)
  )
}
export function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
export function member<const T extends readonly string[]>(value: unknown, values: T): value is T[number] {
  return typeof value === 'string' && values.includes(value)
}
function check(value: unknown): asserts value {
  if (!value) throw new Error('Invalid desktop status')
}
function permission(value: unknown): value is SystemPermission {
  if (
    !object(value) ||
    !count(value.revision) ||
    !member(value.state, [
      'not_required',
      'unknown',
      'not_granted',
      'restricted',
      'restart_required',
      'granted',
    ])
  )
    return false
  switch (value.platform) {
    case 'darwin':
      return (
        member(value.kind, ['accessibility', 'screen_capture', 'input_monitoring']) &&
        text(value.helperBuild) &&
        count(value.processEpoch) &&
        text(value.checkedAt) &&
        Number.isFinite(Date.parse(value.checkedAt))
      )
    case 'win32':
      return member(value.kind, ['integrity', 'interactive_desktop'])
    case 'linux':
      return (
        member(value.kind, ['atspi', 'display', 'portal_source', 'portal_control']) &&
        (value.sourceEpoch === undefined || count(value.sourceEpoch))
      )
    default:
      return false
  }
}
export type PublicState = Pick<LifecycleView, 'enabled' | 'runtime' | 'controlEpoch'> & {
  installation: LifecycleView['installation']['state']
  build?: string
  permissions: Pick<SystemPermission, 'kind' | 'state'>[]
}
export function decodePublicState(raw: unknown): PublicState {
  check(
    object(raw) &&
      typeof raw.enabled === 'boolean' &&
      count(raw.controlEpoch) &&
      member(raw.runtime, ['off', 'provisioning', 'starting', 'limited', 'ready', 'draining', 'failed']),
  )
  const i = raw.installation
  check(
    object(i) &&
      member(i.state, ['absent', 'verified', 'damaged', 'incompatible', 'foreign', 'unknown']) &&
      count(i.revision) &&
      count(i.activeLeases) &&
      count(i.otherOwners) &&
      count(i.inFlightWrites) &&
      member(i.cleanup, ['clear', 'unknown', 'failed']) &&
      (i.installedBuild === undefined || text(i.installedBuild)) &&
      (i.offeredBuild === undefined || text(i.offeredBuild)) &&
      (i.activeChange === undefined ||
        member(i.activeChange, ['install', 'upgrade', 'repair', 'rollback', 'uninstall'])),
  )
  check(Array.isArray(raw.permissions) && raw.permissions.length <= 4)
  const permissions: PublicState['permissions'] = []
  let platform: SystemPermission['platform'] | undefined
  let processEpoch: number | undefined
  for (const p of raw.permissions) {
    check(
      permission(p) &&
        (!platform || platform === p.platform) &&
        !permissions.some((it) => it.kind === p.kind),
    )
    if (raw.runtime === 'ready' && p.platform === 'darwin') {
      processEpoch ??= p.processEpoch
      check(p.helperBuild === i.installedBuild && p.processEpoch === processEpoch)
    }
    platform = p.platform
    permissions.push({ kind: p.kind, state: p.state })
  }
  if (raw.runtime === 'ready' || raw.runtime === 'limited') check(raw.enabled && i.state === 'verified')
  if (raw.runtime === 'ready') {
    check(permissions.length && permissions.every((p) => p.state === 'granted' || p.state === 'not_required'))
    if (platform === 'darwin') {
      for (const kind of ['accessibility', 'screen_capture'])
        check(permissions.some((p) => p.kind === kind && p.state === 'granted'))
    }
  }
  return {
    enabled: raw.enabled,
    runtime: raw.runtime,
    controlEpoch: raw.controlEpoch,
    installation: i.state,
    ...(i.installedBuild ? { build: i.installedBuild } : {}),
    permissions,
  }
}

export function decodeManaged(raw: unknown) {
  check(object(raw) && member(raw.state, ['starting', 'ready', 'stopping', 'failed', 'stopped']))
  return raw.state
}

// Settings and conversation cards share the same owner and activation boundary.
export function useDesktopScope(ctx: ClientContext) {
  const {
    availability,
    session: { readiness },
  } = ctx
  const session = useSyncExternalStore(readiness.subscribe, readiness.getSnapshot)
  const binding = useSyncExternalStore(availability.subscribe, availability.getSnapshot)
  const origin = JSON.stringify([binding?.owner, session.sessionId])
  return {
    session,
    binding: binding?.availability === 'active' && binding.lifetime === 'profile' ? binding : undefined,
    origin,
    key: JSON.stringify([origin, binding?.activationId, session.epoch]),
  }
}
