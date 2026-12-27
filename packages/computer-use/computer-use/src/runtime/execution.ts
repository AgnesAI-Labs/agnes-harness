import { type CuaProvider, createRuntimeFor, type RuntimePorts } from '@agnes/cua'
import type { LaunchSpec, Overlay, Provider } from '@agnes/cua-contract'
import { createComputerUseService, createRegistry } from '../service.js'
import { createDesktopAdmission, type DesktopAdmissionOptions } from './admission.js'

export interface DesktopExecution extends Omit<DesktopAdmissionOptions, 'service'> {
  provider: Provider & Pick<CuaProvider, 'actionCatalog'>
  ports: RuntimePorts
  overlay?: Overlay
}

// Both the runtime allowlist and the reviewed target must describe the same backend.
export function desktopBackend(platform: LaunchSpec['platform']) {
  if (platform === 'darwin') return 'macos'
  if (platform === 'win32') return 'windows'
  throw Error('UNSUPPORTED_PLATFORM')
}

// The host mount supplies publication evidence and a provider, never its own
// execution policy. Create one service and bind all approval handles to it.
export function createDesktopExecution(options: DesktopExecution) {
  const { target, provider, ports, overlay } = options
  const { platform } = target
  if (platform !== provider.platform) throw Error('UNSUPPORTED_PLATFORM')
  const backend = desktopBackend(platform)
  const catalog = provider.actionCatalog?.bind(provider)
  if (catalog && ports.actionCatalog) throw Error('DUPLICATE_ACTION_CATALOG')
  const bindings = catalog
    ? {
        ...ports,
        actionCatalog() {
          const rules = catalog(options.integrity)
          if (rules.providerBuild !== options.integrity) throw Error('UNVERIFIED')
          return rules
        },
      }
    : ports
  const registry = createRegistry()
  registry.register(provider)
  registry.seal()
  const service = createComputerUseService(
    registry,
    createRuntimeFor({ platform, backends: [backend] }),
    bindings,
    target,
    overlay,
  )
  return { service, review: createDesktopAdmission({ ...options, service }) }
}
