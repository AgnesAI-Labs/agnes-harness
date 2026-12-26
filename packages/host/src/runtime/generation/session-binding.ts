import type { PluginGenerationSnapshot, RuntimeGenerationSnapshotStore } from '@agnes/package-manager'
import type { Host, HostOptions } from '../lifecycle/host.js'
import { inheritedGenerationId } from './aliases.js'
import { generationError } from './failure.js'
import { assertPinsMatch, pinnedBindings } from './seam-pins.js'

export function createGenerationSessionBinder(
  store: RuntimeGenerationSnapshotStore,
  live: ReadonlyMap<string, { snapshot: PluginGenerationSnapshot; host: Host }>,
  audit: HostOptions['audit'],
) {
  return (key: string, id: string, host: Host): void => {
    const existing = store.session(key)
    const seams = pinnedBindings(host.seamBindings())
    // The initial, restored and composition callbacks run after Core registers the resolved session.
    const loop = host.kernel.get(key)?.loop
    if (!existing) id = inheritedGenerationId(key, id, host, live, (parent) => store.session(parent))
    // A shared Host can serve an existing session on an equivalent historical generation.
    const pin = existing ?? store.pin(key, id, seams, loop)
    if (pin.generationId !== id && (!existing || live.get(pin.generationId)?.host !== host))
      throw generationError('E_GENERATION_BINDING_CONFLICT', 'session was bound by another worker')
    assertPinsMatch(key, pin.seams, seams)
    if (pin.loop && loop && (pin.loop.id !== loop.id || pin.loop.version !== loop.version))
      throw generationError('E_GENERATION_LOOP_INCOMPATIBLE', 'session loop differs from its generation pin')
    if (!existing)
      audit?.write({
        kind: 'session.seams.pinned',
        detail: { sessionKey: key, generationId: id, seams },
      })
  }
}
