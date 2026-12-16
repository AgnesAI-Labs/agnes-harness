import { dirname } from 'node:path'
import { type ToolRegistry, ToolRegistryView } from '@agnes/core'
import type { MediaGenerationPort } from '@agnes/extension-api'
import { createConfigurationService } from '@agnes/host-infrastructure'
import type { AssembleDeps } from '../assemble/assembly-deps.js'
import { MediaService } from './media-service.js'

type Availability = Readonly<{ image: boolean; video: boolean }>
const unavailable: Availability = { image: false, video: false }

async function availability(source: MediaGenerationPort | MediaService): Promise<Availability> {
  if (source instanceof MediaService) {
    const catalog = await source.catalog()
    return { image: !!catalog.image, video: !!catalog.video }
  }
  const [image, video] = await Promise.all([
    source.hasCapability('image').catch(() => false),
    source.generateVideo ? source.hasCapability('video').catch(() => false) : false,
  ])
  return { image, video }
}

class MediaToolView extends ToolRegistryView {
  constructor(
    private readonly base: ToolRegistry,
    private readonly visible: (name: string) => boolean,
  ) {
    super(base, () =>
      base
        .list()
        .map((tool) => tool.name)
        .filter(visible),
    )
  }

  // Capability listings resolve every tool's identity. Avoid rebuilding the whole list per name.
  override resolve(name: string) {
    return this.visible(name) ? this.base.resolve(name) : undefined
  }
}

/** One live capability snapshot per Host. Tool lookups never read configuration or credentials. */
export function createMediaTools(deps: AssembleDeps, profile: string) {
  const source =
    deps.mediaProvider ??
    new MediaService({
      configuration: createConfigurationService({
        home: deps.homeDir ?? dirname(dirname(deps.profileDir)),
        profileDir: deps.profileDir,
        profile,
      }),
    })
  const port = source instanceof MediaService ? source.asPort() : source
  const owners = new Map<string, string>()
  const views = new WeakMap<ToolRegistry, ToolRegistry>()
  let available = unavailable

  return {
    /** Called only for an extension with the verified Host media grant. */
    portFor(owner: string, extensionId: string) {
      owners.set(extensionId, owner)
      return port
    },
    async prepare() {
      const next = await availability(source).catch(() => unavailable)
      return () => {
        available = next
      }
    },
    view(tools: ToolRegistry) {
      const existing = views.get(tools)
      if (existing) return existing
      const filtered = new MediaToolView(tools, (name) => {
        if (name !== 'generate_image' && name !== 'generate_video') return true
        const tool = tools.resolve(name)
        if (
          !tool?.packageIdentity ||
          tool.source.trust !== 'builtin' ||
          owners.get(tool.source.source) !== tool.packageIdentity
        )
          return true
        return name === 'generate_image' ? available.image : available.video
      })
      views.set(tools, filtered)
      return filtered
    },
  }
}
