import type { SkillDescriptor } from '@agnes/protocol'
import { ResourceAdminApi } from '@agnes/resource-control-web/api'
import type { SkillFeedEntry, SkillFeedStatus } from '@agnes/resource-control-web/types'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { buildInstalledSkillLookup } from './skill-feed-match.js'

export type SkillMarketState = Readonly<{
  entries: readonly SkillFeedEntry[]
  feedStatus: SkillFeedStatus
  installed: readonly SkillDescriptor[]
  loading: boolean
}>

/** Loads the published Skill feed alongside installed runtime Skills for market matching. */
export function useSkillMarket(enabled: boolean, workspaceId?: string) {
  const [state, setState] = useState<SkillMarketState>({
    entries: [],
    feedStatus: 'empty',
    installed: [],
    loading: false,
  })
  const activeRef = useRef(true)

  const load = useCallback(
    async (force = false) => {
      setState((current) => ({ ...current, loading: true }))
      const [feedResult, contextResult] = await Promise.allSettled([
        ResourceAdminApi.skillFeed({ force }),
        ResourceAdminApi.context(),
      ])
      let installed: SkillDescriptor[] = []
      if (contextResult.status === 'fulfilled') {
        try {
          const api = new ResourceAdminApi(contextResult.value, fetch, workspaceId)
          let page = await api.skills()
          installed = [...page.items]
          for (let cursor = page.nextCursor; cursor; ) {
            page = await api.skills(cursor)
            installed.push(...page.items)
            cursor = page.nextCursor
          }
        } catch {
          // Keep the skill feed usable even if the installed list fails to read.
        }
      }
      if (!activeRef.current) return
      setState((current) => ({
        entries: feedResult.status === 'fulfilled' ? feedResult.value.entries : current.entries,
        feedStatus: feedResult.status === 'fulfilled' ? feedResult.value.status : 'failed',
        installed: contextResult.status === 'fulfilled' ? installed : current.installed,
        loading: false,
      }))
    },
    [workspaceId],
  )

  useEffect(() => {
    if (!enabled) return
    activeRef.current = true
    void load(false)
    return () => {
      activeRef.current = false
    }
  }, [enabled, load])

  const installedFor = useMemo(
    () => buildInstalledSkillLookup(state.installed, state.entries),
    [state.installed, state.entries],
  )

  return useMemo(
    () => ({
      state,
      load,
      installedFor,
    }),
    [state, load, installedFor],
  )
}
