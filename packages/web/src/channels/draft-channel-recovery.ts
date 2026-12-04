import { frontendBackendIdentity } from '../remote-frontend.js'
import type { DraftChannelBindError, DraftChannelSelection } from './draft-channel-state.js'

type Recovery = { selection: DraftChannelSelection; bindError: DraftChannelBindError }
const recovery = new Map<string, Recovery>()

function key(sessionId: string): string {
  return `agnes-web-channel-recovery:${JSON.stringify([frontendBackendIdentity(), sessionId])}`
}

export function readChannelRecovery(sessionId: string): Recovery | undefined {
  const storageKey = key(sessionId)
  try {
    const saved = sessionStorage.getItem(storageKey)
    if (saved) return JSON.parse(saved) as Recovery
  } catch {
    // Use the in-memory record when storage is unavailable.
  }
  return recovery.get(storageKey)
}

export function saveChannelRecovery(
  sessionId: string,
  selection: DraftChannelSelection,
  error: DraftChannelBindError,
): void {
  const storageKey = key(sessionId)
  const saved = { selection, bindError: { ...error, message: '' } }
  recovery.set(storageKey, saved)
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(saved))
  } catch {
    // Keep the draft recoverable for the current page.
  }
}

export function clearChannelRecovery(sessionId: string): void {
  const storageKey = key(sessionId)
  recovery.delete(storageKey)
  try {
    sessionStorage.removeItem(storageKey)
  } catch {
    // Storage may be unavailable.
  }
}

export function resetChannelRecoveryForTests(): void {
  for (const storageKey of recovery.keys()) sessionStorage.removeItem(storageKey)
  recovery.clear()
}
