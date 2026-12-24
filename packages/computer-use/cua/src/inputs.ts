import type { Lease } from '@agnes/cua-contract'
import type { CuaOperation } from './tool/types.js'

// One instance per authenticated connection. Only the native guardian knows
// physical key codes and owns the original release events. This earlier gate
// prevents another lease or a changed route from even reaching that guardian.
export function createHeldInputs() {
  const held = new Map<string, { lease: Lease; route: string }>()
  return {
    get pending() {
      return held.size > 0
    },
    cleared(lease: Lease) {
      for (const [input, owner] of held) if (owner.lease === lease) held.delete(input)
    },
    begin(lease: Lease, op: CuaOperation, revision: number) {
      if (op.method !== 'sendKeyEvent' && op.method !== 'toggleMouse') {
        for (const owner of held.values()) if (owner.lease !== lease) throw Error('RESOURCE_BUSY')
        return
      }
      const p = op.params
      const input = 'key' in p ? `key:${p.key}` : `button:${p.mouseButton}`
      const route = JSON.stringify([p.appHandle, p.windowId, p.useSystemInput === true, revision])
      const current = held.get(input)
      if (p.direction === 'down') {
        for (const owner of held.values()) {
          if (owner.lease !== lease || owner.route !== route) throw Error('RESOURCE_BUSY')
        }
        if (current) throw Error('RESOURCE_BUSY')
        held.set(input, { lease, route })
      } else {
        if (!current) throw Error('INVALID_REQUEST')
        if (current.lease !== lease || current.route !== route) throw Error('DENIED')
      }
      return (sent: boolean) => {
        if (p.direction === 'up' ? sent : !sent) held.delete(input)
      }
    },
  }
}
