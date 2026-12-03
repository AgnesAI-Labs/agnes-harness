import type {
  McpServerDefinitionInput,
  McpServerDescriptor,
  McpStatus,
  McpToolCatalogPage,
  ResourceDescriptor,
  ResourceOperation,
  ResourceOperationReceipt,
  SkillDescriptor,
} from '@agnes/protocol'
import type {
  SkillFeedEntry,
  SkillFeedSource,
  SkillFeedStatus,
} from '@agnes/resource-control-contracts/skill-feed'

export type ResourceAdminContext = Readonly<{
  profile: string
  clientId: string
  permissions: readonly string[]
  readOnly: boolean
}>

export type ResourceAdminError = Readonly<{
  code: string
  message: string
}>

export type SkillFeedSnapshot = Readonly<{
  entries: readonly SkillFeedEntry[]
  status: SkillFeedStatus
}>

export type {
  McpServerDefinitionInput,
  McpServerDescriptor,
  McpStatus,
  McpToolCatalogPage,
  ResourceDescriptor,
  ResourceOperation,
  ResourceOperationReceipt,
  SkillDescriptor,
  SkillFeedEntry,
  SkillFeedSource,
  SkillFeedStatus,
}
