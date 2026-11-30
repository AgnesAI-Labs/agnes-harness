import type { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { MediaService } from '@agnes/host'

/** Registers `_agnes/v1/media.catalog` for Settings media model discovery. */
export function registerMedia(ep: LocalEndpoint, deps: { service: MediaService }): void {
  ep.register('_agnes/v1/media.catalog', async () => deps.service.catalog())
}
