import { dirname } from 'node:path'
import { type ToolRegistry, ToolRegistryView } from '@agnes/core'
import type { MediaGenerationPort } from '@agnes/extension-api'
import { createConfigurationService } from '@agnes/host-infrastructure'
import type { MediaCatalogResult } from '@agnes/protocol'
import type { AssembleDeps } from '../assemble/assembly-deps.js'
import { MediaService } from './media-service.js'

type Availability = Readonly<{ image: boolean; video: boolean; catalog?: MediaCatalogResult }>
const unavailable: Availability = { image: false, video: false }

async function availability(source: MediaGenerationPort | MediaService): Promise<Availability> {
  if (source instanceof MediaService) {
    const catalog = await source.catalog()
    return { image: !!catalog.image, video: !!catalog.video, catalog }
  }
  const [image, video] = await Promise.all([
    source.hasCapability('image'),
    source.generateVideo ? source.hasCapability('video') : false,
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

export type MediaPublication = ReturnType<typeof createMediaPublication>

/** Only the outermost serialized Host publishes. A failed broadcast leaves the old selection intact. */
export function createMediaPublication(
  deps: Pick<AssembleDeps, 'mediaProvider' | 'homeDir' | 'profileDir'>,
  profile: string,
) {
  let current: Availability | undefined
  const source =
    deps.mediaProvider ??
    new MediaService({
      publishedDefaults: () => current?.catalog ?? {},
      configuration: createConfigurationService({
        home: deps.homeDir ?? dirname(dirname(deps.profileDir)),
        profileDir: deps.profileDir,
        profile,
      }),
    })
  return {
    port: source instanceof MediaService ? source.asPort() : source,
    async initialize() {
      current ??= await availability(source).catch(() => unavailable)
    },
    async prepare() {
      const next = await availability(source)
      return () => {
        current = next
      }
    },
    available: () => current ?? unavailable,
  }
}

/** Registration ownership stays local to each assembly, even when the selection is shared. */
export function createMediaTools(deps: AssembleDeps, profile: string) {
  const publication = deps.mediaPublication ?? createMediaPublication(deps, profile)
  const owners = new Map<string, string>()
  const views = new WeakMap<ToolRegistry, ToolRegistry>()

  return {
    /** Called only for an extension with the verified Host media grant. */
    portFor(owner: string, extensionId: string) {
      owners.set(extensionId, owner)
      return publication.port
    },
    initialize: publication.initialize,
    prepare: deps.mediaPublication ? undefined : publication.prepare,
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
        return publication.available()[name === 'generate_image' ? 'image' : 'video']
      })
      views.set(tools, filtered)
      return filtered
    },
  }
}
