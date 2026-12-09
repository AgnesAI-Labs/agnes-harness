import type { ToolContext, ToolResult } from '@agnes/extension-api'
import type { Static } from '@sinclair/typebox'
import type { GrepParams } from '../../../tools-core/src/tools/schemas.js'

type Search = (args: Static<typeof GrepParams>, ctx: ToolContext) => Promise<ToolResult>

/** Retry only a diagnosed regex compile error, using the same scoped search implementation. */
export function withGrepMode(search: Search): Search {
  return async (args, ctx) => {
    const literal = args.fixedStrings === true || args.literal === true
    const result = await search({ ...args, literal }, ctx)
    const details = result.details
    if (
      literal ||
      !result.isError ||
      !details ||
      typeof details !== 'object' ||
      Array.isArray(details) ||
      details.code !== 'FS_INVALID_PATTERN'
    )
      return result
    ctx.signal.throwIfAborted()
    const retry = await search({ ...args, literal: true }, ctx)
    const metadata = retry.details
    return {
      ...retry,
      content: [
        ...retry.content,
        {
          type: 'text',
          text: 'literalFallback: true (invalid regular expression; searched as literal text)',
        },
      ],
      details: {
        ...(metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}),
        literalFallback: true,
      },
    }
  }
}
