import { expect, it } from 'vitest'
import { SessionWorkspaceIndex } from '../src/storage/lister.js'
import { SessionPrincipalOwnershipIndex } from '../src/storage/session-ownership.js'
import { SessionPreferencesStore } from '../src/storage/session-preferences.js'
import { ensureSidebarSchema } from '../src/storage/sidebar-schema.js'
import type { TableHandle } from '../src/storage/table.js'
import type { ActivityQuery, ActivityRow } from '../src/storage/workspace-activity.js'
import { WorkspaceIndex } from '../src/storage/workspaces.js'
import { sqliteTables } from './sqlite-tables.js'

const at = '2026-09-12T00:00:00.000Z'
const key = (id: number) => `session-${String(id).padStart(5, '0')}`
const ids = 'WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM ids WHERE i < ?)'

it.each([500, 5_000, 50_000])('pages archived activity in a %i-row workspace directory', async (size) => {
  const tables = sqliteTables()
  const table = tables.table('session_workspaces')
  let rowsRead = 0
  const measured: TableHandle = {
    ...table,
    get<T>(sql: string, params: unknown[] = []) {
      const row = table.get<T>(sql, params)
      rowsRead += row === undefined ? 0 : 1
      return row
    },
    all<T>(sql: string, params: unknown[] = []) {
      const rows = table.all<T>(sql, params)
      rowsRead += rows.length
      return rows
    },
  }
  const index = new SessionWorkspaceIndex(measured)
  const ownership = new SessionPrincipalOwnershipIndex(measured)
  new SessionPreferencesStore(table)
  new WorkspaceIndex(table)
  try {
    table.exec(
      `${ids} INSERT INTO session_workspaces (session_key, cwd, created_at)
       SELECT printf('session-%05d', i), '/repo', ? FROM ids`,
      [size, at],
    )
    table.exec(
      `${ids} INSERT INTO session_principal_ownership
       SELECT printf('session-%05d', i), CASE WHEN i % 100 = 0 THEN 'sparse' ELSE 'dense' END,
              'new', 'active', NULL, NULL FROM ids`,
      [size],
    )
    ensureSidebarSchema(table)
    const lastSparse = key(size)
    const lastDense = key(size - 1)
    const query: ActivityQuery = {
      principalId: 'dense',
      archivedOnly: true,
      q: undefined,
      cwd: '/repo',
      limit: 51,
      after: undefined,
      live: [],
      scope: undefined,
    }
    const readPage = (label: string, input: ActivityQuery) => {
      rowsRead = 0
      const page = index.activityPage(input)
      if (!page) throw new Error(`${label}: unexpected activity fallback`)
      // A small ordinary directory can be fetched as a bounded set. The other ASCII reads
      // should transfer only a page plus a few supplemental rows.
      const maxRowsRead = size === 500 && !input.archivedOnly ? size : page.length + 4
      expect(rowsRead, `${label}: rows transferred to JS`).toBeLessThanOrEqual(maxRowsRead)
      return page
    }
    expect(readPage('empty', query)).toEqual([])
    table.exec('INSERT INTO session_preferences (session_key, archived) VALUES (?, 1)', [lastSparse])
    expect(readPage('empty/dense owner with foreign archives', query)).toEqual([])
    table.exec('DELETE FROM session_preferences')
    table.exec('INSERT INTO session_preferences (session_key, archived) VALUES (?, 1), (?, 1)', [
      lastSparse,
      lastDense,
    ])
    expect(readPage('tail/dense ownership', query)).toEqual([{ key: lastDense, at }])
    expect(readPage('tail/sparse ownership', { ...query, principalId: 'sparse' })).toEqual([
      { key: lastSparse, at },
    ])
    expect(readPage('bounded activity', { ...query, scope: new Set([lastSparse, lastDense]) })).toEqual([
      { key: lastDense, at },
    ])
    expect(readPage('scope excluding the owned archive', { ...query, scope: new Set([lastSparse]) })).toEqual(
      [],
    )
    const recheck = (candidates: string[], expected: string) => {
      const largeSubset = [...candidates, ...Array.from({ length: 502 }, (_, i) => `missing-${i}`)]
      for (const subset of [candidates, largeSubset]) {
        rowsRead = 0
        expect(ownership.activeArchivedSessionIds('dense', subset)).toEqual([expected])
        expect(
          rowsRead,
          `ownership recheck with ${subset.length} candidates: rows transferred to JS`,
        ).toBeLessThanOrEqual(4)
      }
    }
    recheck([lastDense, lastSparse], lastDense)

    table.exec('DELETE FROM session_preferences')
    table.exec(
      `${ids} INSERT INTO session_preferences (session_key, archived)
       SELECT printf('session-%05d', i), 1 FROM ids WHERE i % 2 = 0`,
      [size],
    )
    const lastArchivedDense = key(size - 2)
    recheck([lastDense, lastSparse, lastArchivedDense], lastArchivedDense)
    const ownedIds = Array.from({ length: size }, (_, i) => i + 1).filter((id) => id % 100 !== 0)
    const toRow = (id: number): ActivityRow => ({ key: key(id), at })
    const scan = (input: ActivityQuery, expected: ActivityRow[]) => {
      const mode = input.archivedOnly ? 'archived' : 'ordinary'
      const pageSize = input.limit - 1
      const maxPages = Math.max(1, Math.ceil(expected.length / pageSize))
      let after: ActivityRow | undefined
      for (let pageNumber = 1; pageNumber <= maxPages; pageNumber++) {
        const label = `${mode} page ${pageNumber}`
        const page = readPage(label, { ...input, after })
        const first = page[0]
        if (after) {
          // All activity timestamps tie in this fixture, so progress is strictly by key.
          expect(first !== undefined && first.key > after.key, `${label}: advances past the cursor`).toBe(
            true,
          )
        }
        const offset = (pageNumber - 1) * pageSize
        expect(page, label).toEqual(expected.slice(offset, offset + input.limit))
        if (page.length <= pageSize) return
        after = page[pageSize - 1]
      }
      throw new Error(`${mode} activity did not finish within ${maxPages} pages`)
    }
    const { archivedOnly: _archive, ...ordinaryQuery } = query
    scan(ordinaryQuery, ownedIds.map(toRow))
    scan(query, ownedIds.filter((id) => id % 2 === 0).map(toRow))
  } finally {
    await tables.close()
  }
})
