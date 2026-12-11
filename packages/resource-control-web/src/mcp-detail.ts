import type { McpServerDefinitionInput, McpServerDescriptor } from '@agnes/protocol'
import type { ResourceAdminApi } from './api.js'
import type { ResourceAdminContext } from './types.js'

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
