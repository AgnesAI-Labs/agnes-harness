import { META_KEY, type PageSessionMeta } from '@agnes/protocol'
import type { Client } from '@agnes/sdk/browser'

export async function lookupSession(
  client: Client,
  id: string,
  current: () => boolean = () => true,
): Promise<PageSessionMeta['items'][number] | undefined> {
  if (!current()) return
  try {
    const { capabilities } = await client.initialize()
    if (!current()) return
    const meta = capabilities._meta as { [META_KEY]?: { sessionExactLookup?: unknown } } | undefined
    if (meta?.[META_KEY]?.sessionExactLookup === true) {
      const page = await client.session.list({ q: { exactSessionId: id }, limit: 1 })
      return current() ? page.items.find((row) => row.sessionId === id) : undefined
    }
    const seen = new Set<string>()
    let cursor: string | undefined
    for (;;) {
      const page = await client.session.list({
        q: { prefix: id },
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      })
      if (!current()) return
      const match = page.items.find((row) => row.sessionId === id)
      if (match || page.next === undefined) return match
      if (seen.has(page.next)) throw new Error('session cursor did not advance')
      seen.add(page.next)
      cursor = page.next
    }
  } catch (error) {
    if (current()) throw error
  }
}
