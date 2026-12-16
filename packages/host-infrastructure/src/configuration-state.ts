import type {
  ApplicationSelection,
  AuxiliaryModelSlots,
  ChildEngineSettings,
  ConfigModel,
  ConfigSaveInput,
  PresentationRoleSelections,
  SessionDefaults,
} from '@agnes/protocol'

export type StoredConfigurationV1 = {
  version: 1
  profile: string
  revision: number
  provider: {
    id: string
    baseUrl: string
    model: string
    credentialRef: string
    models: ConfigModel[]
  }
}

export type StoredAccount = StoredConfigurationV1['provider'] & {
  modelSelection?: string[]
  modelOverrides?: ConfigModel[]
  accountId: string
  label: string
  route: string
  enabled: boolean
  authType: 'api-key' | 'oauth'
  networkTimeouts?: ConfigSaveInput['networkTimeouts']
}
export type StoredConfiguration = {
  executionRevision?: number
  application?: ApplicationSelection
  roleSelections?: PresentationRoleSelections
  modelSlots?: AuxiliaryModelSlots
  version: 2
  profile: string
  revision: number
  accounts: StoredAccount[]
  defaultAccountId: string | null
  sessionDefaults?: SessionDefaults
  childEngines?: ChildEngineSettings
  /** Defaults-only writes must preserve the existing YAML provider overlay. */
  inheritProvider?: true
}

export function retainedConfiguration(current: StoredConfiguration | undefined) {
  return {
    ...(current?.roleSelections === undefined ? {} : { roleSelections: current.roleSelections }),
    ...(current?.application === undefined ? {} : { application: current.application }),
    ...(current?.modelSlots === undefined ? {} : { modelSlots: current.modelSlots }),
    ...(current?.sessionDefaults === undefined ? {} : { sessionDefaults: current.sessionDefaults }),
    ...(current?.childEngines === undefined ? {} : { childEngines: current.childEngines }),
  }
}
