import {
  mandatoryObserverEvent,
  mandatoryObserverTaint,
  observerEnvironmentSecrets,
} from '@agnes/error-sanitization/observer'
import { memoryPrivateEvent } from '@agnes/extension-api'
import { type EventEnvelope, isPrivateControlEvent } from '@agnes/protocol'
import type { ObserverReadPort } from './observer-contract.js'

const environmentSecrets = observerEnvironmentSecrets(process.env)
export type ObserverPrivacy = Awaited<ReturnType<ObserverReadPort['privacy']>>
export function requireObserverPrivacy(value: ObserverPrivacy): ObserverPrivacy {
  if (
    !value ||
    typeof value.memory !== 'boolean' ||
    !Array.isArray(value.privateRoots) ||
    !value.privateRoots.length ||
    value.privateRoots.some((root) => typeof root !== 'string' || !root) ||
    (value.workspace !== undefined && typeof value.workspace !== 'string')
  )
    throw Error('observerPrivacyUnavailable')
  return value
}
/** Shared mandatory boundary for official and custom providers. */
export function filterObserverEvent(
  event: Readonly<EventEnvelope>,
  privacy: ObserverPrivacy,
  tainted: boolean,
  secrets: readonly string[] = environmentSecrets,
) {
  return mandatoryObserverEvent<Readonly<EventEnvelope>>(
    event,
    requireObserverPrivacy(privacy),
    tainted,
    { private: isPrivateControlEvent, structural: memoryPrivateEvent },
    secrets,
  )
}
/** Exactly `filterObserverEvent(...)?.tainted`, without building the filtered event. */
export function observerEventTaint(
  event: Readonly<EventEnvelope>,
  privacy: ObserverPrivacy,
  tainted: boolean,
  secrets: readonly string[] = environmentSecrets,
): boolean | undefined {
  return mandatoryObserverTaint<Readonly<EventEnvelope>>(
    event,
    requireObserverPrivacy(privacy),
    tainted,
    { private: isPrivateControlEvent, structural: memoryPrivateEvent },
    secrets,
  )
}
export class ObserverPrivacyGraph {
  private readonly parents = new Map<string, Set<string>>()
  private readonly taint = new Set<string>()
  link(a: string, b: string): void {
    if (!a || !b || a === b) return
    for (const [from, to] of [
      [a, b],
      [b, a],
    ]) {
      let links = this.parents.get(from!)
      if (!links) {
        links = new Set()
        this.parents.set(from!, links)
      }
      links.add(to!)
    }
    if (this.taint.has(a) || this.taint.has(b)) this.mark(a)
  }
  mark(id: string): void {
    const pending = [id],
      seen = new Set<string>()
    while (pending.length) {
      const current = pending.pop()!
      if (seen.has(current)) continue
      seen.add(current)
      this.taint.add(current)
      pending.push(...(this.parents.get(current) ?? []))
    }
  }
  inspect(
    id: string,
    event: Readonly<EventEnvelope>,
    privacy: ObserverPrivacy,
    secrets: readonly string[],
  ): void {
    if (isPrivateControlEvent(event)) return
    const data = event.data as Record<string, unknown>
    if (data && typeof data === 'object') {
      if (event.type.startsWith('subagent/') && typeof data.childKey === 'string')
        this.link(id, data.childKey)
      if (
        event.type === 'session/start' &&
        data.parent &&
        typeof data.parent === 'object' &&
        typeof (data.parent as { key?: unknown }).key === 'string'
      )
        this.link(id, (data.parent as { key: string }).key)
    }
    if (observerEventTaint(event, privacy, this.taint.has(id), secrets)) this.mark(id)
  }
  connected(id: string): Set<string> {
    const result = new Set<string>(),
      pending = [id]
    while (pending.length) {
      const key = pending.pop()!
      if (!result.has(key)) {
        result.add(key)
        pending.push(...(this.parents.get(key) ?? []))
      }
    }
    return result
  }
  has(id: string): boolean {
    return this.taint.has(id)
  }
}
