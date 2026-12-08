import type { McpServerDefinitionInput, McpServerDescriptor } from '@agnes/protocol'
import { type LocaleTranslator, resourceFailureLabel } from '@agnes/web-ui'
import type { ResourceAdminApi } from './api.js'
import { sandboxProfileOf } from './mcp-form.js'
import type { ResourceAdminContext } from './types.js'

export async function mcpDetailStatus(
  api: Pick<ResourceAdminApi, 'mcpStatus'>,
  server: McpServerDescriptor,
  t: LocaleTranslator,
  detailT: LocaleTranslator,
  locale: string,
): Promise<readonly (readonly [string, string])[]> {
  const value = await api.mcpStatus(server.serverId)
  const facts: (readonly [string, string])[] = [[t('fact.connection'), value.connectionState]]
  if (server.transportKind === 'stdio')
    facts.push([t('sandbox.title'), t(`sandbox.${sandboxProfileOf(server.definition)}`)])
  facts.push(
    [t('fact.tools'), String(value.toolCount)],
    [t('fact.observed-revision'), value.observedRevision ?? t('fact.none')],
    [t('fact.catalog-revision'), value.catalogRevision ?? t('fact.none')],
    [t('fact.updated-at'), new Date(value.observedAt).toLocaleString(locale)],
  )
  if (value.lastSafeError)
    facts.push([
      t('fact.safe-error'),
      detailT('safe-error', {
        code: value.lastSafeError.code,
        message: resourceFailureLabel(value.lastSafeError.code, t),
      }),
    ])
  return facts
}

type ToolReview = NonNullable<McpServerDefinitionInput['toolReviews']>[number]

export function mcpReviewHandler(
  page: {
    api(): Pick<ResourceAdminApi, 'mcpUpdate'>
    track(receipt: { operationId: string }): Promise<boolean>
    showError(error: unknown): void
  },
  server: McpServerDescriptor,
  context: ResourceAdminContext | undefined,
): { onToolReview?: (reviews: readonly ToolReview[]) => Promise<boolean> } {
  if (
    context?.readOnly !== false ||
    !context.permissions.includes('mcp.manage') ||
    !context.permissions.includes('mcp.trust')
  )
    return {}
  return {
    async onToolReview(reviews) {
      const toolReviews = new Map(server.definition.toolReviews?.map((review) => [review.digest, review]))
      for (const review of reviews) toolReviews.set(review.digest, review)
      try {
        const receipt = await page.api().mcpUpdate(server.serverId, server.revision, {
          ...server.definition,
          toolReviews: [...toolReviews.values()],
        })
        return await page.track(receipt)
      } catch (error) {
        page.showError(error)
        return false
      }
    },
  }
}
