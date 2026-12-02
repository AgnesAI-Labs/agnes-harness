import { marketplaceMcpDocument } from '@agnes/daemon'
import {
  type McpMarketEntry,
  type McpMarketSnapshot,
  parseMcpMarket,
} from '@agnes/resource-control-contracts/mcp-market'

const REFRESH_MS = 10 * 60_000
const RETRY_MS = 60_000
const READ_TIMEOUT_MS = 10_000

/**
 * Reads the published `servers.json` MCP market on demand and caches the last successful snapshot
 * for 10 minutes. Failures retain previous entries while reporting `status: 'failed'` so the UI
 * distinguishes an outage from an empty catalog.
 */
export function createMcpMarket(base?: string, fetcher?: typeof globalThis.fetch) {
  const loadStatic = marketplaceMcpDocument(base, fetcher)
  let entries: readonly McpMarketEntry[] = []
  let failed = false
  let nextReadAt = 0
  let pending: Promise<void> | undefined

  const refresh = (retry = false): Promise<void> => {
    if (pending) return pending
    if (!loadStatic) return Promise.resolve()
    const now = Date.now()
    if (!retry && now < nextReadAt) return Promise.resolve()
    pending = (async () => {
      try {
        const raw = await loadStatic(AbortSignal.timeout(READ_TIMEOUT_MS))
        if (!Array.isArray(raw)) throw new Error('MCP market document must be an array')
        const parsed = parseMcpMarket(raw, (message) => console.warn(message))
        const hasNonBuiltin = raw.some(
          (item) =>
            typeof item === 'object' &&
            item !== null &&
            (item as Record<string, unknown>).is_builtin !== true,
        )
        if (hasNonBuiltin && parsed.length === 0)
          throw new Error('MCP market document contained no valid entries')
        entries = parsed
        failed = false
        nextReadAt = Date.now() + REFRESH_MS
      } catch (error) {
        console.warn(
          '[mcp-market] Static MCP catalog read failed:',
          error instanceof Error ? error.message : String(error),
        )
        failed = true
        nextReadAt = Date.now() + RETRY_MS
      } finally {
        pending = undefined
      }
    })()
    return pending
  }

  return Object.freeze({
    current: (): readonly McpMarketEntry[] => entries,
    refresh,
    async readWithStatus(retry = false): Promise<McpMarketSnapshot> {
      await refresh(retry)
      return {
        entries,
        status: failed ? 'failed' : entries.length > 0 ? 'ok' : 'empty',
      }
    },
  })
}
