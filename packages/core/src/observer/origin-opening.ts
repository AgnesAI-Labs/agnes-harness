import type { Event } from '@agnes/core-common/types'
import type { AppendedExtra, SessionLogImpl } from '@agnes/core-ledger/log/session-log'
import type { SessionImpl } from '../step/session.js'
import {
  bindObserverOrigin,
  type ObserverOriginSlot,
  type OriginGeneration,
  openObserverOrigin,
} from './origin.js'
import { forkObserverSession } from './origin-birth.js'

/**
 * The Kernel's Observer origin wiring for one session open, held as one handle: the fork's birth
 * capture, the origin generation the tracked writer feeds, its binding to the session, and its close
 * when the open fails before a session exists. The Host fills the slot after the Kernel exists, so an
 * open reads it when it first needs it and keeps that one answer, including the slot's admission
 * decision, for its fork, open and bind steps. `open` takes the closed session this open replaces,
 * whose owner the generation may reuse.
 */
export function observerOriginOpening(slot: ObserverOriginSlot | undefined) {
  let birth: object | undefined
  let generation: OriginGeneration | undefined
  let selected: { bridge: ObserverOriginSlot['current'] } | undefined
  const bridge = () => {
    selected ??= { bridge: slot?.current && slot.admits?.() !== false ? slot.current : undefined }
    return selected.bridge
  }
  return {
    async fork(
      parent: SessionLogImpl,
      boundary: number,
      key: string,
      opener: Parameters<SessionLogImpl['forkInto']>[2],
    ): Promise<SessionLogImpl> {
      const opening = await forkObserverSession(bridge(), parent, boundary, key, opener)
      birth = opening.birth
      return opening.log
    },
    committed: (events: Event[], extra: AppendedExtra) => generation?.committed(events, extra),
    open(log: SessionLogImpl, lane: string, previous?: SessionImpl): void {
      generation = openObserverOrigin(bridge(), log, lane, previous, birth)
    },
    bind(session: SessionImpl): void {
      bindObserverOrigin(session, generation, bridge(), (next) => {
        generation = next
      })
    },
    close: () => generation?.close(),
  }
}

/**
 * Whether the Host's trusted local admission inspects a new session: only a root session opened for
 * live work, never a child, an import, or a session opened without its start hooks or background writers.
 */
export const observerAdmits = (so: {
  parent?: unknown
  imported?: unknown
  skipSessionStartHooks?: boolean
  skipBackgroundWriters?: boolean
}): boolean => !so.parent && !so.imported && !so.skipSessionStartHooks && !so.skipBackgroundWriters
