import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MemorySessionPrincipalOwnership,
  SessionPrincipalOwnershipIndex,
} from '../src/storage/session-ownership.js'
import { SessionPreferencesStore } from '../src/storage/session-preferences.js'
import { sqliteTables } from './sqlite-tables.js'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe.each([
  [
    'memory',
    () => ({
      ownership: new MemorySessionPrincipalOwnership(),
      close: async (): Promise<void> => undefined,
    }),
  ],
  [
    'sqlite',
    () => {
      const tables = sqliteTables()
      return {
        ownership: new SessionPrincipalOwnershipIndex(tables.table('session_principal_ownership')),
        close: (): Promise<void> => tables.close(),
      }
    },
  ],
])('session principal ownership: %s', (_name, fixture) => {
  it('binds once, permits the same owner, and refuses reassignment', async () => {
    const f = fixture()
    expect(f.ownership.resolve('session-a')).toBeUndefined()
    expect(f.ownership.bindNew('session-a', 'owner-a')).toBe(true)
    expect(f.ownership.resolve('session-a')).toBeUndefined()
    expect(f.ownership.bindNew('session-a', 'owner-a')).toBe(true)
    expect(f.ownership.bindNew('session-a', 'owner-b')).toBe(false)
    expect(f.ownership.activateNew('session-a', 'owner-a')).toBe(true)
    expect(f.ownership.resolve('session-a')).toEqual({ active: true, principalId: 'owner-a' })
    expect(f.ownership.activeSessionIds('owner-a')).toEqual(['session-a'])
    expect(f.ownership.activeSessionIds('owner-b')).toEqual([])
    await f.close()
  })

  it('inherits only from the authenticated parent owner and never rewrites a child', async () => {
    const f = fixture()
    expect(f.ownership.bindNew('parent', 'owner-a')).toBe(true)
    expect(f.ownership.activateNew('parent', 'owner-a')).toBe(true)
    expect(f.ownership.inherit('missing', 'child', 'owner-a', 7)).toBe(false)
    expect(f.ownership.inherit('parent', 'child', 'owner-b', 7)).toBe(false)
    expect(f.ownership.inherit('parent', 'parent', 'owner-a', 7)).toBe(false)
    expect(f.ownership.inherit('parent', 'child', 'owner-a', 7)).toBe(true)
    expect(f.ownership.resolve('child')).toBeUndefined()
    expect(f.ownership.lineage('child')).toBeUndefined() // pending forks are not visible yet
    expect(f.ownership.inherit('parent', 'child', 'owner-a', 8)).toBe(false)
    expect(f.ownership.inherit('parent', 'child', 'owner-a', 7)).toBe(true)
    expect(f.ownership.bindNew('child', 'owner-a')).toBe(false)
    expect(f.ownership.activateFork('parent', 'child', 'owner-a', 7)).toBe(true)
    expect(f.ownership.bindNew('other-child', 'owner-b')).toBe(true)
    expect(f.ownership.activateNew('other-child', 'owner-b')).toBe(true)
    expect(f.ownership.inherit('parent', 'other-child', 'owner-a', 7)).toBe(false)
    expect(f.ownership.resolve('child')).toEqual({ active: true, principalId: 'owner-a' })
    expect(f.ownership.lineage('child')).toEqual({ parent: 'parent', forkAt: 7 })
    expect(f.ownership.lineage('parent')).toBeUndefined()
    expect(f.ownership.lineage('other-child')).toBeUndefined()
    await f.close()
  })

  it('withdraws only its own owner’s reservation back to pending, keeping its identity', async () => {
    const f = fixture()
    expect(f.ownership.bindNew('parent', 'owner-a') && f.ownership.activateNew('parent', 'owner-a')).toBe(
      true,
    )
    expect(f.ownership.withdraw('parent', 'owner-b')).toBe(false)
    expect(f.ownership.withdraw('missing', 'owner-a')).toBe(false)
    expect(f.ownership.withdraw('parent', 'owner-a')).toBe(true)
    expect(f.ownership.resolve('parent')).toBeUndefined()
    expect(f.ownership.ownsNewReservation('parent', 'owner-a')).toBe(true)
    expect(f.ownership.activeSessionIds('owner-a')).toEqual([])
    expect(f.ownership.activateNew('parent', 'owner-a')).toBe(true)
    expect(f.ownership.inherit('parent', 'child', 'owner-a', 3)).toBe(true)
    expect(f.ownership.activateFork('parent', 'child', 'owner-a', 3)).toBe(true)
    expect(f.ownership.withdraw('child', 'owner-a')).toBe(true)
    expect(f.ownership.lineage('child')).toBeUndefined()
    expect(f.ownership.activateFork('parent', 'child', 'owner-a', 4)).toBe(false)
    expect(f.ownership.activateFork('parent', 'child', 'owner-a', 3)).toBe(true)
    expect(f.ownership.lineage('child')).toEqual({ parent: 'parent', forkAt: 3 })
    await f.close()
  })

  it('rejects malformed identities without creating a claim', async () => {
    const f = fixture()
    for (const value of ['', 'bad\u0000id', 'x'.repeat(513)]) {
      expect(f.ownership.bindNew(value, 'owner-a')).toBe(false)
      expect(f.ownership.bindNew('session-a', value)).toBe(false)
      expect(f.ownership.resolve(value)).toBeUndefined()
    }
    expect(f.ownership.resolve('session-a')).toBeUndefined()
    await f.close()
  })

  it('records the creator with the first reservation only, through replays and activation, never later', async () => {
    const f = fixture()
    expect(f.ownership.bindNew('app', 'owner-a', 'bundled-app')).toBe(true)
    expect(f.ownership.creator('app')).toBe('bundled-app')
    // A creation interrupted before activation and replayed by any caller keeps the first creator.
    expect(f.ownership.bindNew('app', 'owner-a')).toBe(true)
    expect(f.ownership.bindNew('app', 'owner-b', 'bundled-app')).toBe(false)
    expect(f.ownership.activateNew('app', 'owner-a')).toBe(true)
    expect(f.ownership.bindNew('app', 'owner-a')).toBe(true)
    expect(f.ownership.creator('app')).toBe('bundled-app')
    // A reservation made without one is never given one, pending or active.
    expect(f.ownership.bindNew('plain', 'owner-a')).toBe(true)
    expect(f.ownership.bindNew('plain', 'owner-a', 'bundled-app')).toBe(true)
    expect(f.ownership.creator('plain')).toBeUndefined()
    expect(f.ownership.activateNew('plain', 'owner-a')).toBe(true)
    expect(f.ownership.bindNew('plain', 'owner-a', 'bundled-app')).toBe(true)
    expect(f.ownership.creator('plain')).toBeUndefined()
    // A fork inherits the owner, not the creator.
    expect(f.ownership.inherit('app', 'app/child', 'owner-a', 3)).toBe(true)
    expect(f.ownership.activateFork('app', 'app/child', 'owner-a', 3)).toBe(true)
    expect(f.ownership.creator('app/child')).toBeUndefined()
    // An unknown creator reserves nothing.
    expect(f.ownership.bindNew('odd', 'owner-a', 'someone-else' as never)).toBe(false)
    expect(f.ownership.creator('odd')).toBeUndefined()
    expect(f.ownership.bindNew('odd', 'owner-a')).toBe(true)
    expect(f.ownership.creator('odd')).toBeUndefined()
    expect(f.ownership.creator('missing')).toBeUndefined()
    await f.close()
  })
})

it('keeps the creator across sqlite reopen and adds none to a database that predates it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-session-creator-'))
  roots.push(root)
  const file = join(root, 'owners.db')
  // The ownership table as a release without creators left it, with a session it reserved.
  const before = sqliteTables(file)
  const old = before.table('session_principal_ownership')
  old.exec(`CREATE TABLE session_principal_ownership (
    session_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, reservation_kind TEXT NOT NULL,
    reservation_state TEXT NOT NULL, parent_session_id TEXT, boundary_seq INTEGER)`)
  old.exec(
    "INSERT INTO session_principal_ownership VALUES ('superagent:worker:old', 'owner-a', 'new', 'active', NULL, NULL)",
  )
  await before.close()
  const first = sqliteTables(file)
  const upgraded = new SessionPrincipalOwnershipIndex(first.table('session_principal_ownership'))
  expect(upgraded.resolve('superagent:worker:old')).toEqual({ active: true, principalId: 'owner-a' })
  expect(upgraded.bindNew('superagent:worker:old', 'owner-a', 'bundled-app')).toBe(true)
  expect(upgraded.creator('superagent:worker:old')).toBeUndefined()
  expect(upgraded.bindNew('superagent:worker:new', 'owner-a', 'bundled-app')).toBe(true)
  await first.close()
  const second = sqliteTables(file)
  const reopened = new SessionPrincipalOwnershipIndex(second.table('session_principal_ownership'))
  // Reopened before activation, as after a stop mid-creation: the replay finds the creator it began with.
  expect(reopened.bindNew('superagent:worker:new', 'owner-a')).toBe(true)
  expect(reopened.activateNew('superagent:worker:new', 'owner-a')).toBe(true)
  expect(reopened.creator('superagent:worker:new')).toBe('bundled-app')
  expect(reopened.creator('superagent:worker:old')).toBeUndefined()
  await second.close()
})

it('persists the immutable principal across sqlite reopen', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-session-owner-'))
  roots.push(root)
  const file = join(root, 'owners.db')
  const first = sqliteTables(file)
  expect(
    new SessionPrincipalOwnershipIndex(first.table('session_principal_ownership')).bindNew(
      'session-a',
      'owner-a',
    ),
  ).toBe(true)
  expect(
    new SessionPrincipalOwnershipIndex(first.table('session_principal_ownership')).activateNew(
      'session-a',
      'owner-a',
    ),
  ).toBe(true)
  await first.close()
  const second = sqliteTables(file)
  const reader = second.table('session_principal_ownership')
  const reopened = new SessionPrincipalOwnershipIndex({
    ...reader,
    transaction: (fn) => {
      reader.exec('BEGIN IMMEDIATE')
      try {
        const result = fn()
        reader.exec('COMMIT')
        return result
      } catch (error) {
        reader.exec('ROLLBACK')
        throw error
      }
    },
  })
  expect(reopened.resolve('session-a')).toEqual({ active: true, principalId: 'owner-a' })
  expect(reopened.bindNew('session-a', 'owner-b')).toBe(false)
  const concurrent = sqliteTables(file)
  const writer = concurrent.table('session_principal_ownership')
  try {
    writer.exec('BEGIN IMMEDIATE')
    writer.exec(
      "UPDATE session_principal_ownership SET reservation_state = 'pending' WHERE session_id = 'session-a'",
    )
    expect(reopened.activePageIds('owner-a', ['session-a'])).toEqual(['session-a'])
    writer.exec('COMMIT')
    expect(reopened.activePageIds('owner-a', ['session-a'])).toEqual([])
  } finally {
    await concurrent.close()
    await second.close()
  }
})

it('rejects proxy and accessor-bearing storage capabilities without invoking them', () => {
  expect(
    () =>
      new SessionPrincipalOwnershipIndex(
        new Proxy({} as never, {
          get() {
            throw new Error('must not execute')
          },
        }),
      ),
  ).toThrow('session principal ownership unavailable')
  let touched = false
  const hostile = Object.defineProperty({}, 'exec', {
    enumerable: true,
    get() {
      touched = true
      return () => undefined
    },
  })
  expect(() => new SessionPrincipalOwnershipIndex(hostile as never)).toThrow(
    'session principal ownership unavailable',
  )
  expect(touched).toBe(false)
})

it('rechecks untrusted SQLite page candidates against current active ownership', async () => {
  const tables = sqliteTables()
  const table = tables.table('session_principal_ownership')
  const ownership = new SessionPrincipalOwnershipIndex(table)
  const parent = ' ~'.repeat(256)
  const candidates = [
    'child',
    'other',
    'pending',
    'missing',
    'child',
    '',
    'bad\0id',
    'x'.repeat(513),
    'e\u0301',
  ]
  expect(ownership.bindNew(parent, 'owner-a') && ownership.activateNew(parent, 'owner-a')).toBe(true)
  expect(ownership.bindNew('other', 'owner-b') && ownership.activateNew('other', 'owner-b')).toBe(true)
  expect(ownership.bindNew('pending', 'owner-a')).toBe(true)
  expect(ownership.inherit(parent, 'child', 'owner-a', Number.MAX_SAFE_INTEGER)).toBe(true)
  expect(ownership.activePageIds('owner-a', candidates)).toEqual([])
  expect(ownership.activateFork(parent, 'child', 'owner-a', Number.MAX_SAFE_INTEGER)).toBe(true)
  const page = ownership.activePageIds('owner-a', candidates)
  expect(page).toEqual(['child'])
  expect(Object.isFrozen(page)).toBe(true)
  expect(ownership.withdraw('child', 'owner-a')).toBe(true)
  expect(ownership.activePageIds('owner-a', candidates)).toEqual([])
  expect(ownership.activateFork(parent, 'child', 'owner-a', Number.MAX_SAFE_INTEGER)).toBe(true)
  expect(ownership.activePageIds('owner-a', candidates)).toEqual(['child'])
  table.exec(
    "UPDATE session_principal_ownership SET parent_session_id = 'invalid' WHERE session_id IN ('other', 'pending')",
  )
  expect(ownership.activePageIds('owner-a', ['other', 'child'])).toEqual(['child'])
  expect(ownership.activePageIds('owner-a', ['pending', 'child'])).toEqual(['child'])
  const missing = Array.from({ length: 500 }, (_, i) => `missing-${i}`)
  expect(ownership.activePageIds('owner-a', [...missing, 'child'])).toEqual(['child'])
  expect(ownership.activePageIds('owner-a', [...missing, ...candidates])).toEqual(['child'])

  expect(ownership.bindNew('é', 'owner-a') && ownership.activateNew('é', 'owner-a')).toBe(true)
  expect(ownership.bindNew('会话', '用户') && ownership.activateNew('会话', '用户')).toBe(true)
  expect(ownership.bindNew('父会话', 'owner-a') && ownership.activateNew('父会话', 'owner-a')).toBe(true)
  expect(ownership.inherit('父会话', '子会话', 'owner-a', 7)).toBe(true)
  expect(ownership.activateFork('父会话', '子会话', 'owner-a', 7)).toBe(true)
  const unicode = ownership.activePageIds('owner-a', [...candidates, '会话', 'é', 'é', '子会话'])
  expect(new Set(unicode)).toEqual(new Set(['child', 'é', '子会话']))
  expect(unicode).toHaveLength(3)
  expect(Object.isFrozen(unicode)).toBe(true)
  expect(ownership.activePageIds('owner-a', ['父会话', '会话'])).toEqual(['父会话'])
  const empty = ownership.activePageIds('owner-a', [])
  expect(empty).toEqual([])
  expect(Object.isFrozen(empty)).toBe(true)
  expect(ownership.activePageIds('用户', ['é', '会话', '会话'])).toEqual(['会话'])
  await tables.close()
  for (const invalid of ['', 'bad\0id', 'x'.repeat(513), 'e\u0301']) {
    expect(ownership.activePageIds(invalid, candidates)).toEqual(ownership.activeSessionIds(invalid))
  }
  for (const owner of ['owner-a', '用户']) {
    expect(() => ownership.activePageIds(owner, [])).toThrow('session principal ownership unavailable')
  }
})

it('fails closed even when a corrupt active ownership row is outside the SQLite page', async () => {
  const tables = sqliteTables()
  const table = tables.table('session_principal_ownership')
  const ownership = new SessionPrincipalOwnershipIndex(table)
  const preferences = new SessionPreferencesStore(tables.table('session_preferences'))
  for (const id of ['session-a', '会话', 'é']) {
    expect(ownership.bindNew(id, 'owner-a')).toBe(true)
    expect(ownership.activateNew(id, 'owner-a')).toBe(true)
  }
  preferences.archive('session-a', true)
  expect(ownership.activeArchivedSessionIds('owner-a', [])).toEqual([])
  expect(ownership.activeArchivedSessionIds('owner-a', ['session-a', '会话'])).toEqual(['session-a'])
  expect(() => ownership.activeArchivedSessionIds('', ['session-a'])).toThrow()
  const unavailable = 'session principal ownership unavailable'
  for (const [id, kind, parent, boundary] of [
    ['bad', 'new', 'forged-parent', null],
    ['bad', 'new', null, 1],
    ['bad', 'unknown', null, null],
    ['bad', 'fork', null, 1],
    ['bad', 'fork', 'parent', null],
    ['bad', 'fork', 'parent', 0],
    ['bad', 'fork', 'parent', 1.5],
    ['bad', 'fork', 'parent', 'invalid'],
    ['bad', 'fork', 'parent', Number.MAX_SAFE_INTEGER + 1],
    ...[
      null,
      '',
      'x'.repeat(513),
      'bad\0id',
      'bad\nid',
      'bad\u007f',
      'e\u0301',
      new Uint8Array([65]),
    ].flatMap((value) => [
      [value, 'new', null, null],
      ['bad', 'fork', value, 1],
    ]),
  ]) {
    table.exec("INSERT INTO session_principal_ownership VALUES (?, 'owner-a', ?, 'active', ?, ?)", [
      id,
      kind,
      parent,
      boundary,
    ])
    expect(() => ownership.activeSessionIds('owner-a')).toThrow(unavailable)
    expect(() => ownership.activePageIds('owner-a', ['session-a', '会话'])).toThrow(unavailable)
    expect(() => ownership.activePageIds('owner-a', [])).toThrow(unavailable)
    expect(() => ownership.activeArchivedSessionIds('owner-a', ['session-a'])).toThrow(unavailable)
    expect(() => ownership.activeArchivedSessionIds('owner-a')).toThrow(unavailable)
    expect(ownership.activePageIds('owner-b', ['session-a', '会话'])).toEqual([])
    table.exec('DELETE FROM session_principal_ownership WHERE session_id IS ?', [id])
  }
  await tables.close()
})
