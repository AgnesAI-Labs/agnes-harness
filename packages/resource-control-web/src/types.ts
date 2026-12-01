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
  McpMarketEntry,
  McpMarketField,
  McpMarketSnapshot,
} from '@agnes/resource-control-contracts/mcp-market'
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
  McpMarketEntry,
  McpMarketField,
  McpMarketSnapshot,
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
