import type { ToolContext, ToolResult } from '@agnes/extension-api'
import type { Static } from '@sinclair/typebox'
import type { GrepParams } from '../../../tools-core/src/tools/schemas.js'

type Search = (args: Static<typeof GrepParams>, ctx: ToolContext) => Promise<ToolResult>

// Skip quoted metacharacters and character classes when recognizing syntax outside the common dialect.
function unsupportedRegex(pattern: string): boolean {
  let inClass = false
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') {
      const escaped = pattern[++i] ?? ''
      if (!inClass && (/[1-9]/.test(escaped) || (escaped === 'k' && pattern[i + 1] === '<'))) return true
    } else if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (!inClass && ch === '(' && /^\(\?(?:[=!]|<[=!])/.test(pattern.slice(i, i + 4))) return true
  }
  return false
}

/** Retry only a diagnosed regex compile error, using the same scoped search implementation. */
export function withGrepMode(search: Search): Search {
  return async (args, ctx) => {
    ctx.signal.throwIfAborted()
    const literal = args.fixedStrings === true || args.literal === true
    if (!literal && unsupportedRegex(args.pattern))
      return {
        isError: true,
        details: { code: 'FS_UNSUPPORTED_PATTERN' },
        content: [
          {
            type: 'text',
            text: 'Look-around and backreferences are unsupported. Simplify the regex or use fixedStrings for literal text.',
          },
        ],
      }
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
