import type { SessionOption } from '@agnes/web-ui'
import { useLayoutEffect, useRef, useState } from 'react'
import type { JobsSessionSource, sessionJobsApi } from './jobs-api.js'

const SESSION_STORAGE_KEY = 'agnes.jobs.session'

export function useJobsSessions(
  sessions: JobsSessionSource,
  api: ReturnType<typeof sessionJobsApi>,
  isCurrent: () => boolean,
) {
  const [choices, setChoices] = useState<SessionOption[]>()
  const [selected, setSelected] = useState<SessionOption>()
  const [failed, setFailed] = useState(false)
  const epoch = useRef(0)
  const load = useRef<() => void>()

  useLayoutEffect(() => {
    const rows = new Map<string, SessionOption>()
    const seen = new Set<string>()
    let cursor: string | undefined
    let paused = false
    setChoices(undefined)
    setSelected(undefined)

    async function read() {
      const request = ++epoch.current
      const active = () => request === epoch.current && isCurrent()
      setFailed(false)
      try {
        let current: SessionOption | undefined
        do {
          if (!active()) return
          const page = sessions.listPage ? await sessions.listPage(cursor) : { items: await sessions.list() }
          if (!active()) return
          for (const row of page.items) {
            if (!rows.has(row.id)) rows.set(row.id, row)
          }
          if (cursor) seen.add(cursor)
          cursor = page.next && !seen.has(page.next) ? page.next : undefined
          current = rows.get(sessions.current() ?? '')
          if (!active()) return
          if (current && cursor && !paused) {
            paused = true
            setSelected(current)
            return
          }
        } while (cursor)

        const sorted = [...rows.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        load.current = undefined
        setChoices(sorted)
        let saved: SessionOption | undefined
        try {
          const id = localStorage.getItem(SESSION_STORAGE_KEY)
          if (id) {
            saved = rows.get(id)
            if (!saved) localStorage.removeItem(SESSION_STORAGE_KEY)
          }
        } catch {
          /* A blocked preference store must not make sessions unavailable. */
        }
        rows.clear()
        seen.clear()
        if (paused) return
        let choice = current ?? saved
        if (!choice) {
          for (const row of sorted.slice(0, 7)) {
            if (!active()) return
            try {
              if ((await api.read(row.id)).jobs.length) {
                choice = row
                break
              }
            } catch {
              /* Try the next recent session. */
            }
          }
        }
        if (active()) setSelected(choice ?? sorted[0])
      } catch {
        if (active()) setFailed(true)
      }
    }
    load.current = read
    void read()
    return () => {
      epoch.current++
      load.current = undefined
    }
  }, [sessions, api, isCurrent])

  function select(id: string) {
    const choice = choices?.find((row) => row.id === id)
    if (!choice || !isCurrent()) return
    epoch.current++
    setSelected(choice)
    try {
      localStorage.setItem(SESSION_STORAGE_KEY, id)
    } catch {
      /* Switching sessions does not require persisting the choice. */
    }
  }

  function onOpenChange(open: boolean) {
    if (choices) return
    if (open) load.current?.()
    else epoch.current++
  }

  return { choices, selected, failed, select, onOpenChange, retry: () => load.current?.() }
}
