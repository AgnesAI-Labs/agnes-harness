import type { SeamRuntime } from '@agnes/core-effects/effects/wrap'
import type { ResourceEntry } from '@agnes/extension-api'
import type { Actor } from '@agnes/protocol'
import type { RegisteredResource } from '../registry/resources.js'
import type { DispatchContext, HookEngine } from './engine.js'

export type ResourceDiscoveryInputs = {
  registered(): readonly RegisteredResource[]
  /** Host capability selection is intersected after principal authorization, including hook candidates. */
  select?(entries: readonly ResourceEntry[]): readonly ResourceEntry[]
  actor(): Actor
  cwd(): string
  principals: Pick<SeamRuntime, 'authorize'>
}
export type ResourceDiscovery = { resources: ResourceEntry[] }

/** Author handlers add candidates; only the principals seam decides what may be disclosed. */
export async function discoverResources(
  engine: HookEngine,
  input: ResourceDiscoveryInputs,
  context: DispatchContext,
): Promise<ResourceDiscovery> {
  const actor = structuredClone(input.actor()),
    cwd = input.cwd()
  const candidates = input.registered().map(({ entry }) => structuredClone(entry))
  await engine.dispatch('resources_discover', () => ({ actor, cwd, registered: candidates }), context, {
    accept: (value) => {
      if (value.resources) candidates.push(...value.resources)
    },
  })
  const resources: ResourceEntry[] = []
  for (const entry of candidates) {
    if (context.signal.aborted) break
    let cancel = () => {}
    const cancelled = new Promise<undefined>((resolve) => {
      cancel = () => resolve(undefined)
      context.signal.addEventListener('abort', cancel, { once: true })
    })
    try {
      const decision = await Promise.race([
        input.principals.authorize(structuredClone(actor), 'discover', { kind: entry.kind, id: entry.id }),
        cancelled,
      ])
      if (!context.signal.aborted && decision?.effect === 'allow') resources.push(entry)
    } catch {
      /* An unavailable authorizer never grants discovery. */
    } finally {
      context.signal.removeEventListener('abort', cancel)
    }
  }
  // A cancelled request cannot publish a partial disclosure or injected context.
  if (context.signal.aborted) return { resources: [] }
  const selected = input.select && new Set(input.select(structuredClone(resources)).map((entry) => entry.id))
  return context.signal.aborted
    ? { resources: [] }
    : { resources: selected ? resources.filter((entry) => selected.has(entry.id)) : resources }
}
