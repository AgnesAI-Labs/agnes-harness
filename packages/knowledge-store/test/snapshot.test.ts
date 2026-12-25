import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type KnowledgeStore, openKnowledgeStore } from '../src/index.js'

/** Set by a test: runs once, from inside the first channel's statement of the next search. */
const probe: { during?: (() => void) | undefined } = {}

vi.mock('@agnes/lexical-search', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agnes/lexical-search')>()
  return {
    ...actual,
    search: (db: DatabaseSync, input: string, options: Parameters<typeof actual.search>[2] = {}) => {
      const during = probe.during
      if (!during || !options.where) return actual.search(db, input, options)
      let fired = false
      db.function('kb_test_probe', { deterministic: false }, () => {
        if (!fired) {
          fired = true
          during()
        }
        return 1
      })
      return actual.search(db, input, {
        ...options,
        where: { sql: `kb_test_probe() AND (${options.where.sql})`, params: options.where.params },
      })
    },
  }
})

const dirs: string[] = []
afterEach(() => {
  probe.during = undefined
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const me = { principal: 'me' }
const text = { kind: 'text' } as const

/** The reader's clock is ahead of the writer's, so the write is in effect at the reader's query time. */
function stores() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-snapshot-'))
  dirs.push(dir)
  const file = join(dir, 'kb.db')
  const reader = openKnowledgeStore(file, () => 50_000)
  const writer = openKnowledgeStore(file, () => 30_000)
  return { reader, writer }
}

function seed(store: KnowledgeStore) {
  store.ingest(
    {
      uri: 'runbook',
      text: 'Failover drill runs every quarter.\n\nPager rotation is weekly.',
      origin: text,
      effectiveAt: 10_000,
    },
    me,
  )
  return store.addClaim(
    {
      subject: 'drill cadence',
      text: 'The failover drill is quarterly',
      origin: 'source',
      cite: '[kb:runbook@v1#L1-1]',
      quote: 'every quarter',
    },
    me,
  ).id
}

const query = { query: 'failover drill', ...me }

describe('one read snapshot per search', () => {
  for (const [name, write] of [
    [
      'a version replacement',
      (w: KnowledgeStore) =>
        w.ingest({ uri: 'runbook', text: 'Failover drill runs every month.', origin: text }, me),
    ],
    [
      'a deletion record',
      (w: KnowledgeStore) => w.ingest({ uri: 'runbook', deleted: true, origin: text }, me),
    ],
    ['a claim retraction', (w: KnowledgeStore, id: number) => w.retract({ id, reason: 'drill moved' }, me)],
    [
      'a conflict side',
      (w: KnowledgeStore) => {
        w.ingest({ uri: 'notice', text: 'The exercise runs monthly.', origin: text }, me)
        w.addClaim(
          {
            subject: 'drill cadence',
            text: 'The failover drill is monthly',
            origin: 'source',
            cite: '[kb:notice@v1#L1-1]',
            quote: 'monthly',
          },
          me,
        )
      },
    ],
  ] as const) {
    it(`does not see ${name} committed by another connection during the search`, () => {
      const { reader, writer } = stores()
      const id = seed(reader)
      const before = JSON.stringify(reader.search(query))
      let committed = false
      probe.during = () => {
        write(writer, id)
        committed = true
      }
      const during = JSON.stringify(reader.search(query))
      probe.during = undefined
      expect(committed).toBe(true)
      expect(during).toBe(before)
      const after = reader.search(query)
      expect(JSON.stringify(after)).not.toBe(before)
      if (name === 'a version replacement')
        expect(after.hits.map((h) => [h.kind, h.seq, h.text])).toContainEqual([
          'passage',
          2,
          'Failover drill runs every month.',
        ])
      if (name === 'a deletion record') expect(after.hits.map((h) => h.kind)).toEqual(['deleted'])
      if (name === 'a claim retraction') {
        expect(after.hits.some((h) => h.kind === 'claim')).toBe(false)
        expect(after.hits.flatMap((h) => h.claims).map((c) => [c.id, c.status])).toEqual([[id, 'retracted']])
      }
      if (name === 'a conflict side') {
        expect(
          after.hits.filter((h) => h.kind === 'claim').map((h) => [h.uri, h.claims[0]?.conflict]),
        ).toEqual([
          ['runbook', 'drill cadence'],
          ['notice', 'drill cadence'],
        ])
      }
      writer.close()
      reader.close()
    })
  }
})
