import type {
  McpServerDefinitionInput,
  McpServerDescriptor,
  McpStatus,
  McpToolCatalogPage,
  ResourceOperation,
  ResourceOperationReceipt,
  SkillDescriptor,
  SkillRootStatus,
  SkillScanReport,
  TrustState,
} from '@agnes/protocol'
import { isMcpMarketEntry } from '@agnes/resource-control-contracts/mcp-market'
import { isSkillFeedEntry } from '@agnes/resource-control-contracts/skill-feed'
import { appServerErrorMessage } from '@agnes/web-ui'
import type {
  McpMarketSnapshot,
  ResourceAdminContext,
  ResourceAdminError,
  SkillFeedSnapshot,
} from './types.js'

export const RESOURCE_ADMIN_API_ROOT = '/admin/resources/api'
type FetchLike = typeof fetch
type ErrorResponse = {
  error?: { code?: unknown; message?: unknown; data?: { code?: unknown; messageKey?: unknown } }
}

export class ResourceAdminApiError extends Error {
  readonly details: ResourceAdminError
  constructor(details: ResourceAdminError) {
    super(details.message)
    this.name = 'ResourceAdminApiError'
    this.details = details
  }
}
export const resourceAdminError = (error: unknown): ResourceAdminError =>
  error instanceof ResourceAdminApiError
    ? error.details
    : {
        code: 'RESOURCE_ADMIN_UNAVAILABLE',
        message: 'The resource admin service is temporarily unavailable. Try again later.',
      }

function safeError(
  value: unknown,
  fallback = 'The resource admin service is temporarily unavailable. Try again later.',
): ResourceAdminError {
  if (!value || typeof value !== 'object') return { code: 'RESOURCE_ADMIN_UNAVAILABLE', message: fallback }
  const error = value as ErrorResponse
  return {
    code:
      typeof error.error?.data?.code === 'string'
        ? error.error.data.code
        : typeof error.error?.code === 'string'
          ? error.error.code
          : 'RESOURCE_ADMIN_UNAVAILABLE',
    message:
      appServerErrorMessage(
        error.error,
        typeof document === 'undefined' ? 'en' : document.documentElement.lang,
      ) ?? (typeof error.error?.message === 'string' ? error.error.message : fallback),
  }
}
function commandId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    return `web-resource-${crypto.randomUUID()}`
  return `web-resource-${Date.now()}-${Math.random().toString(36).slice(2)}`
}
async function json(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return undefined
  }
}
function isContext(value: unknown): value is ResourceAdminContext {
  if (!value || typeof value !== 'object') return false
  const context = value as Partial<ResourceAdminContext>
  return (
    typeof context.profile === 'string' &&
    typeof context.clientId === 'string' &&
    Array.isArray(context.permissions) &&
    typeof context.readOnly === 'boolean'
  )
}

/** Browser-only facade for fixed resource-management BFF routes. */
export class ResourceAdminApi {
  readonly #fetch: FetchLike
  readonly #context: ResourceAdminContext
  readonly #workspaceId?: string
  constructor(context: ResourceAdminContext, fetcher: FetchLike = fetch, workspaceId?: string) {
    this.#context = context
    this.#fetch = fetcher
    if (workspaceId) this.#workspaceId = workspaceId
  }
  static async context(fetcher: FetchLike = fetch): Promise<ResourceAdminContext> {
    const response = await fetcher(`${RESOURCE_ADMIN_API_ROOT}/context`, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
    const body = await json(response)
    if (!response.ok)
      throw new ResourceAdminApiError(
        safeError(body, response.status === 403 ? 'You do not have resource admin permission.' : undefined),
      )
    if (!isContext(body))
      throw new ResourceAdminApiError({
        code: 'RESOURCE_ADMIN_CONTEXT_INVALID',
        message: 'The resource admin context is invalid. Reopen the page.',
      })
    return body
  }
  static async mcpMarket(
    options: Readonly<{ retry?: boolean }> = {},
    fetcher: FetchLike = fetch,
  ): Promise<McpMarketSnapshot> {
    const path = options.retry ? 'mcp/market/refresh' : 'mcp/market'
    const response = await fetcher(`${RESOURCE_ADMIN_API_ROOT}/${path}`, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
    const body = (await json(response)) as { entries?: unknown; status?: unknown } | undefined
    if (!response.ok)
      throw new ResourceAdminApiError(
        safeError(body, response.status === 403 ? 'You do not have resource admin permission.' : undefined),
      )
    const entries = Array.isArray(body?.entries) ? body.entries.filter(isMcpMarketEntry) : []
    const status =
      body?.status === 'ok' || body?.status === 'empty' || body?.status === 'failed'
        ? body.status
        : entries.length > 0
          ? 'ok'
          : 'empty'
    return { entries, status }
  }
  static async skillFeed(
    options: Readonly<{ force?: boolean }> = {},
    fetcher: FetchLike = fetch,
  ): Promise<SkillFeedSnapshot> {
    const path = options.force ? 'skills/feed/refresh' : 'skills/feed'
    const response = await fetcher(`${RESOURCE_ADMIN_API_ROOT}/${path}`, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
    const body = (await json(response)) as { entries?: unknown; status?: unknown } | undefined
    if (!response.ok)
      throw new ResourceAdminApiError(
        safeError(body, response.status === 403 ? 'You do not have resource admin permission.' : undefined),
      )
    const entries = Array.isArray(body?.entries) ? body.entries.filter(isSkillFeedEntry) : []
    const status =
      body?.status === 'ok' || body?.status === 'empty' || body?.status === 'failed'
        ? body.status
        : entries.length > 0
          ? 'ok'
          : 'empty'
    return { entries, status }
  }
  async skills(cursor?: string): Promise<{
    items: SkillDescriptor[]
    nextCursor?: string
    skillRoots?: SkillRootStatus[]
    skillScanReport?: SkillScanReport
  }> {
    return this.#post('skills/list', {
      profile: this.#context.profile,
      kind: 'skill',
      ...(cursor ? { cursor } : {}),
      ...(this.#workspaceId ? { workspaceId: this.#workspaceId } : {}),
    })
  }
  /** Rebase a list cursor only when another page is explicitly requested after a mutation. */
  async skillsThrough(loadedCount: number): Promise<{ items: SkillDescriptor[]; nextCursor?: string }> {
    let page = await this.skills()
    const items = [...page.items]
    while (page.nextCursor && items.length <= loadedCount) {
      page = await this.skills(page.nextCursor)
      items.push(...page.items)
    }
    return { ...page, items }
  }
  async skill(resourceId: string): Promise<SkillDescriptor> {
    return this.#post('skills/get', {
      profile: this.#context.profile,
      resourceId,
    })
  }
  async refresh(rootKey?: string): Promise<ResourceOperationReceipt> {
    return this.#effect('skills/refresh', {
      ...(rootKey ? { rootKey } : {}),
      ...(this.#workspaceId ? { workspaceId: this.#workspaceId } : {}),
    })
  }
  async skillRemove(resourceId: string, expectedRevision: string): Promise<ResourceOperationReceipt> {
    return this.#effect('skills/remove', { resourceId, expectedRevision })
  }
  async skillPriority(
    resourceId: string,
    expectedRevision: string,
    expectedPriority: number,
    priority: number | null,
  ): Promise<ResourceOperationReceipt> {
    return this.#effect('skills/priority', {
      resourceId,
      expectedRevision,
      expectedPriority,
      priority,
    })
  }
  async skillTrust(
    resourceId: string,
    expectedRevision: string,
    trust: TrustState,
  ): Promise<ResourceOperationReceipt> {
    return this.#effect('skills/trust', {
      resourceId,
      expectedRevision,
      trust,
    })
  }
  async skillDesired(
    resourceId: string,
    expectedRevision: string,
    state: 'enabled' | 'disabled',
  ): Promise<ResourceOperationReceipt> {
    return this.#effect('skills/desired', {
      resourceId,
      expectedRevision,
      state,
      config: { kind: 'none' },
    })
  }
  async operation(operationId: string): Promise<ResourceOperation> {
    return this.#post('operations/get', {
      profile: this.#context.profile,
      operationId,
    })
  }
  async cancel(operationId: string): Promise<ResourceOperationReceipt> {
    return this.#effect('operations/cancel', { operationId })
  }
  async mcp(cursor?: string): Promise<{ items: McpServerDescriptor[]; nextCursor?: string }> {
    return this.#post('mcp/list', {
      profile: this.#context.profile,
      ...(cursor ? { cursor } : {}),
    })
  }
  async mcpGet(serverId: string): Promise<McpServerDescriptor> {
    return this.#post('mcp/get', { profile: this.#context.profile, serverId })
  }
  async mcpStatus(serverId: string): Promise<McpStatus> {
    return this.#post('mcp/status', {
      profile: this.#context.profile,
      serverId,
    })
  }
  async mcpTools(serverId: string, cursor?: string): Promise<McpToolCatalogPage> {
    return this.#post('mcp/tools', {
      profile: this.#context.profile,
      serverId,
      ...(cursor ? { cursor } : {}),
    })
  }
  async mcpCreate(definition: McpServerDefinitionInput): Promise<ResourceOperationReceipt> {
    return this.#effect('mcp/create', { definition })
  }
  async mcpUpdate(
    serverId: string,
    expectedRevision: string,
    definition: McpServerDefinitionInput,
  ): Promise<ResourceOperationReceipt> {
    return this.#effect('mcp/update', {
      serverId,
      expectedRevision,
      definition,
    })
  }
  async mcpRemove(serverId: string, expectedRevision: string): Promise<ResourceOperationReceipt> {
    return this.#effect('mcp/remove', { serverId, expectedRevision })
  }
  async mcpTrust(
    serverId: string,
    expectedRevision: string,
    trust: TrustState,
  ): Promise<ResourceOperationReceipt> {
    return this.#effect('mcp/trust', { serverId, expectedRevision, trust })
  }
  async mcpTest(serverId: string, expectedRevision: string): Promise<ResourceOperationReceipt> {
    return this.#effect('mcp/test', { serverId, expectedRevision })
  }
  async mcpEnable(serverId: string, expectedRevision: string): Promise<ResourceOperationReceipt> {
    return this.#effect('mcp/enable', { serverId, expectedRevision })
  }
  async mcpDisable(serverId: string, expectedRevision: string): Promise<ResourceOperationReceipt> {
    return this.#effect('mcp/disable', { serverId, expectedRevision })
  }
  async mcpReconnect(serverId: string, expectedRevision: string): Promise<ResourceOperationReceipt> {
    return this.#effect('mcp/reconnect', { serverId, expectedRevision })
  }
  async #effect<T extends Record<string, unknown>>(
    path: string,
    params: T,
  ): Promise<ResourceOperationReceipt> {
    return this.#post(path, {
      profile: this.#context.profile,
      clientId: this.#context.clientId,
      commandId: commandId(),
      ...params,
    })
  }
  async #post<T>(path: string, body: object): Promise<T> {
    const fetcher = this.#fetch
    const response = await fetcher(`${RESOURCE_ADMIN_API_ROOT}/${path}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    const result = await json(response)
    if (!response.ok)
      throw new ResourceAdminApiError(
        safeError(
          result,
          response.status === 403 ? 'You do not have permission to perform this operation.' : undefined,
        ),
      )
    return result as T
  }
}
