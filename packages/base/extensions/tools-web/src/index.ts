import type { SearchProvider } from '@agnes/extension-api'
import { type Context, defineAgnesPlugin } from '@agnes/plugin-runtime'
import { webFetchTool } from './fetch.js'
import { createWebSearchTool, webSearchTool } from './search.js'

export const TOOLS_WEB = [webFetchTool, webSearchTool] as const

/** Whether web_search can search now. A provider that cannot tell is taken as ready. */
export function searchUsable(provider: SearchProvider | undefined): boolean {
  if (!provider) return false
  try {
    return provider.ready?.() ?? true
  } catch {
    return false
  }
}

/**
 * web_fetch is always registered. web_search is registered only while a search backend is usable,
 * so a model never sees a tool that can only fail. Readiness is checked when the extension starts,
 * when a session starts and when a turn ends, so a backend configured mid-session is offered from
 * the next turn.
 */
export function createToolsWebExtension(provider?: SearchProvider) {
  return defineAgnesPlugin({
    inject: ['tools', 'hooks'],
    apply(ctx: Context) {
      const search = createWebSearchTool(provider)
      let disposeSearch: (() => void) | undefined
      const sync = (): void => {
        const usable = searchUsable(provider)
        if (usable && !disposeSearch) disposeSearch = ctx.tools.register(search)
        else if (!usable && disposeSearch) {
          disposeSearch()
          disposeSearch = undefined
        }
      }
      const disposeFetch = ctx.tools.register(webFetchTool)
      sync()
      const disposers = [
        disposeFetch,
        ctx.hooks.register('session_start', async () => sync()),
        ctx.hooks.register('turn_end', async () => sync()),
      ]
      return () => {
        disposeSearch?.()
        disposeSearch = undefined
        for (const dispose of disposers.reverse()) dispose()
      }
    },
  })
}
export default createToolsWebExtension()
