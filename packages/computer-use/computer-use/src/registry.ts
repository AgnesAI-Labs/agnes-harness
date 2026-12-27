import type { Platform, Provider, Registry } from '@agnes/cua-contract'
export function createRegistry(): Registry {
  const providers = new Map<Platform, Provider>()
  let sealed = false
  return {
    register(provider) {
      if (sealed) throw new Error('REGISTRY_SEALED')
      if (providers.has(provider.platform)) throw new Error('DUPLICATE_PROVIDER')
      providers.set(provider.platform, provider)
    },
    resolve(target) {
      if (!sealed) throw new Error('REGISTRY_OPEN')
      const provider = providers.get(target)
      if (!provider) throw new Error('UNSUPPORTED_PLATFORM')
      return provider
    },
    seal() {
      sealed = true
    },
  }
}
