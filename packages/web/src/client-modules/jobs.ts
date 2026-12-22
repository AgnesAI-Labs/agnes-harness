import type { Client } from '@agnes/sdk/browser'
import { bindJobsSessions } from '@agnes/web-admin/settings/jobs-api'
import { workbenchPanels } from '@agnes/web-client'
import { TerminalPanel, terminalCount } from '@agnes/web-conversation/workbench/terminal'

/** The shared jobs client contribution consumes the session service contract, independent of its owner. */
export function registerJobsClientContribution(): () => void {
  if (workbenchPanels.get('terminal')) return () => undefined
  return workbenchPanels.register({
    id: 'terminal',
    order: 50,
    edge: 'right',
    titleKey: 'workbench.terminal.title',
    count: terminalCount,
    component: TerminalPanel,
  })
}

let activeBinding: symbol | undefined
let releaseTerminal: (() => void) | undefined

/** The application supplies its existing authenticated client and current selection. */
export function bindJobsClient(input: {
  client: Client
  current(): string | undefined
  /** The name the sidebar gives a session whose stored title is still empty. */
  untitled(id: string, createdAt: string): string
}): () => void {
  const binding = Symbol()
  activeBinding = binding
  function assertActive() {
    if (activeBinding !== binding) throw new Error('Sessions unavailable')
  }
  const stopJobsSessions = bindJobsSessions({
    call: (method, params) => input.client.call(method, params),
    current: input.current,
    async list() {
      const rows: Awaited<ReturnType<Client['session']['list']>>['items'] = []
      const seen = new Set<string>()
      let cursor: string | undefined
      do {
        assertActive()
        if (cursor) seen.add(cursor)
        const page = await input.client.session.list({ limit: 500, ...(cursor ? { cursor } : {}) })
        assertActive()
        rows.push(...page.items)
        cursor = page.next
      } while (cursor && !seen.has(cursor))
      // The sidebar hides archived sessions and names untitled ones from their first message; the
      // picker offers the same sessions under the same names.
      const options = rows
        .filter((row) => !row.archived)
        .map((row) => {
          const title = row.title || input.untitled(row.sessionId, row.createdAt)
          assertActive()
          return {
            id: row.sessionId,
            title,
            workspace: row.cwd?.split(/[\\/]/).filter(Boolean).at(-1) ?? '',
            createdAt: row.createdAt,
          }
        })
      assertActive()
      return options
    },
  })
  // Panel notifications can synchronously replace or release the binding.
  if (activeBinding === binding && !workbenchPanels.get('terminal')) {
    const release = registerJobsClientContribution()
    if (activeBinding) releaseTerminal = release
    else release()
  }
  return () => {
    if (activeBinding !== binding) return
    activeBinding = undefined
    stopJobsSessions()
    if (activeBinding) return
    const release = releaseTerminal
    releaseTerminal = undefined
    release?.()
  }
}
