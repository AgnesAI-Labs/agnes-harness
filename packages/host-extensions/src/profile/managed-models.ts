import type { ProfileModelsPort } from '@agnes/extension-api'
import { rpcError } from '@agnes/protocol'

/** The Host-verified row a managed service calls models for, and the life of that service instance. */
export interface ManagedModelsCaller {
  readonly packageId: string
  readonly integrity: string
  readonly rowId: string
  /** Aborted when the service instance is retired: its calls end with it. */
  readonly signal: AbortSignal
  /** Throws unless the row is still this profile's current activation of the plugin. */
  assertCurrent(): void
}

export type ManagedModelsFactory = (caller: ManagedModelsCaller) => ProfileModelsPort

const denied = async (): Promise<never> => {
  throw rpcError('CAPABILITY_DENIED')
}

/** What a managed service without the reviewed `model` declaration receives. */
const deniedManagedModels: ProfileModelsPort = { list: denied, invoke: denied }

/** The port one service instance receives; `modelsRow` is set only by a reviewed `model: true`. */
export function managedModels(
  factory: ManagedModelsFactory | undefined,
  service: Readonly<{ packageId: string; integrity: string; modelsRow?: string }>,
  signal: AbortSignal,
  assertOwner: () => void,
): ProfileModelsPort {
  const { packageId, integrity, modelsRow: rowId } = service
  if (rowId === undefined || !factory) return deniedManagedModels
  const assertCurrent = () => {
    if (signal.aborted) throw rpcError('CAPABILITY_DENIED')
    assertOwner()
  }
  return factory({ packageId, integrity, rowId, signal, assertCurrent })
}
