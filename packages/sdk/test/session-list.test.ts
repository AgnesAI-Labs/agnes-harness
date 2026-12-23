import { META_KEY, type SessionListParams } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { localAuth } from '../src/auth.js'
import { createClient } from '../src/client.js'
import { memoryJournal } from '../src/journal.js'
import { fakeEndpoint } from './helpers/fake-endpoint.js'
import { flakyEndpoint } from './helpers/flaky-endpoint.js'

const method = '_agnes/v1/session.list'
const archived = {
  q: { archivedOnly: true, cwd: '/synthetic', prefix: 'a', text: 'title' },
  limit: 3,
  cursor: 'opaque',
  includePromptTitles: true,
} as const

function setup(sessionArchivedList: () => unknown) {
  const endpoint = flakyEndpoint({
    initialize: () => ({
      protocolVersion: 1,
      agentCapabilities: { _meta: { [META_KEY]: { sessionArchivedList: sessionArchivedList() } } },
    }),
    [method]: () => ({ items: [] }),
  })
  const client = createClient({
    transport: { kind: 'inproc', endpoint: fakeEndpoint({}).endpoint },
    transportFactories: { inproc: () => endpoint.factory },
    authProviders: { local: () => localAuth() },
    journal: memoryJournal(),
    reconnect: { baseMs: 1, maxMs: 5, jitter: 0 },
  })
  const sent = () => endpoint.calls.filter((call) => call.method === method).map((call) => call.params)
  return { client, endpoint, sent }
}

it.each([true, false, 'true', undefined])('uses the advertised archive capability %j', async (flag) => {
  const { client, sent } = setup(() => flag)
  try {
    const { capabilities } = await client.initialize()
    if (flag === true) await expect(client.session.list(archived)).resolves.toEqual({ items: [] })
    else await expect(client.session.list(archived)).rejects.toMatchObject({ kind: 'unsupported' })

    // Editing the public snapshot cannot grant a capability or remove a negotiated one.
    capabilities._meta = { [META_KEY]: { sessionArchivedList: flag !== true } }
    if (flag === true) await expect(client.session.list(archived)).resolves.toEqual({ items: [] })
    else await expect(client.session.list(archived)).rejects.toMatchObject({ kind: 'unsupported' })

    for (const invalid of [
      { q: { archivedOnly: false } },
      { q: { archivedOnly: 'true' } },
      { q: { archivedOnly: true, exactSessionId: 'a' } },
      { q: { archivedOnly: true }, sidebar: { groupId: 'unassigned' } },
    ]) {
      await expect(client.session.list(invalid as SessionListParams)).rejects.toMatchObject({
        kind: 'protocol-violation',
      })
    }
    await client.session.list({ q: { text: 'title' } })
    expect(sent()).toEqual([...(flag === true ? [archived, archived] : []), { q: { text: 'title' } }])
  } finally {
    await client.close()
  }
})

it('rechecks negotiation when the initialized connection drops before session.list dispatch', async () => {
  let flag: unknown = true
  const { client, endpoint, sent } = setup(() => flag)
  try {
    await client.initialize()
    const pending = client.session.list(archived)
    flag = undefined
    endpoint.drop()
    await expect(pending).rejects.toMatchObject({ kind: 'unsupported' })
    expect(sent()).toEqual([])
  } finally {
    await client.close()
  }
})
