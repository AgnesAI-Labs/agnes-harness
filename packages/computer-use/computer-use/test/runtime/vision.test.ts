import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { syntheticCall } from '@agnes/cua-testkit'
import { expect, it, vi } from 'vitest'
import { macHistoryPorts, openMacHistory } from '../../src/runtime/mac-history.js'
import { epochFor, home, png } from '../fixtures/mac-history.js'

it('separates history from publishing, protects the hourly budget and retires in-flight tickets offline', async () => {
  const dir = home()
  const owner = syntheticCall
  const step = {
    toolUseId: 'tool',
    operationId: 'op',
    actionId: 'action',
    phase: 'before',
    observation: 'obs',
    geometryRevision: 1,
    grantRevision: 1,
    controlEpoch: 0,
    appIdentity: 'fixture',
    targetDigest: 'target',
  } as const
  const id = 'a'.repeat(64)
  const file = join(dir, 'desktop-history.json')
  let receipt: string | undefined
  const allow = (token: string) =>
    writeFileSync(
      file,
      JSON.stringify([
        {
          ...epochFor(dir, owner.profile, owner),
          id: token,
          revision: 1,
          duration: 3600000,
          until: Date.now() + 3600000,
        },
      ]),
      { mode: 0o600 },
    )
  const store = macHistoryPorts(
    dir,
    () => true,
    () => receipt,
    (app) => app === 'fixture',
    () => 'b'.repeat(64),
  )
  const signal = new AbortController().signal
  const take = vi.fn(async (consent: () => void) => {
    consent()
    return png()
  })
  try {
    const record = store.evidence.record
    if (!record) throw Error('missing recorder')
    await record(owner, step, take, signal)
    expect(take).not.toHaveBeenCalled()
    expect(() => store.reserve(owner, 'history')).toThrow()
    allow(id)
    receipt = id
    await record(owner, step, take, signal)
    await record(owner, step, take, signal)
    expect(take).toHaveBeenCalledTimes(1)
    // History of an existing frame consumes a write, even if no new pixels
    // are requested. A duplicate slot must not spend another write.
    for (let i = 1; i < 120; i++) await record(owner, { ...step, toolUseId: `history-${i}` }, take, signal)
    await expect(record(owner, { ...step, toolUseId: 'overflow' }, take, signal)).rejects.toThrow(
      'RESOURCE_BUSY',
    )
    expect(take).toHaveBeenCalledTimes(120)
    expect(() => store.reserve(owner, 'history')).toThrow('RESOURCE_BUSY')
    for (let i = 0; i < 120; i++) store.reserve(owner)
  } finally {
    store.close()
  }
  const reader = openMacHistory(dir, () => true)
  try {
    expect(() => reader.reserve({ ...owner, lane: 'new' })).toThrow('RESOURCE_BUSY')
    expect(() => reader.reserve({ ...owner, session: 'other', profile: 'another' })).toThrow('RESOURCE_BUSY')
    const [shot] = await reader.list(owner, 'tool')
    expect(await reader.fetch(owner, shot.id, 'detail', signal)).toEqual(png())
    const pending = reader.issue(owner, shot.id, 'thumb')
    allow('b'.repeat(64))
    expect(() => reader.redeem(owner, pending, signal)).toThrow()
    allow(id)
    expect(await reader.list(owner, 'tool')).toMatchObject([{ state: 'revoked' }])
  } finally {
    reader.close()
  }
})

it('shares a rolling device allowance and reserves both wait samples or neither', () => {
  const dir = home()
  const a = syntheticCall
  const b = { ...a, actor: 'other', profile: 'other', session: 'second' }
  const session = (id: string) =>
    macHistoryPorts(
      dir,
      (p) => p.session === id,
      () => undefined,
      () => false,
      () => undefined,
    )
  const first = session(a.session)
  const second = session(b.session)
  const start = Date.now()
  const now = vi.spyOn(Date, 'now').mockReturnValue(start)
  try {
    for (let i = 0; i < 20; i++) {
      first.reserve(a, 'wait')
      second.reserve(b, 'wait')
    }
    expect(() => first.reserve(a, 'wait')).toThrow('RESOURCE_BUSY')
    now.mockReturnValue(start + 1000)
    for (let i = 0; i < 40; i++) second.reserve(b)
    expect(() => first.reserve(a)).toThrow('RESOURCE_BUSY')
    now.mockReturnValue(start + 3599999)
    expect(() => second.reserve(b)).toThrow('RESOURCE_BUSY')
    now.mockReturnValue(start + 3600000)
    for (let i = 0; i < 79; i++) first.reserve(a)
    expect(() => second.reserve(b, 'wait')).toThrow('RESOURCE_BUSY')
    first.reserve(a)
    expect(() => second.reserve(b)).toThrow('RESOURCE_BUSY')
    now.mockReturnValue(start + 3601000)
    second.reserve(b, 'wait')
  } finally {
    now.mockRestore()
    first.close()
    second.close()
  }
})

it('retains old capture debt and refuses a competing SQLite writer without a partial debit', () => {
  const dir = home()
  openMacHistory(dir, () => true).close()
  const db = new DatabaseSync(join(dir, 'mac-history', 'history.sqlite'))
  db.exec('DROP TABLE captures; CREATE TABLE captures (session TEXT NOT NULL, at INTEGER NOT NULL)')
  const old = db.prepare('INSERT INTO captures VALUES (?,?)')
  for (let i = 0; i < 119; i++) old.run('old-scope', Date.now())
  const store = openMacHistory(dir, () => true)
  try {
    db.exec('BEGIN IMMEDIATE')
    expect(() => store.reserve(syntheticCall)).toThrow('RESOURCE_BUSY')
    db.exec('ROLLBACK')
    store.reserve(syntheticCall)
    expect(() => store.reserve({ ...syntheticCall, session: 'other' })).toThrow('RESOURCE_BUSY')
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
    store.close()
  }
})

it('rejects a history receipt from another chat in the same profile', async () => {
  const dir = home()
  const owner = syntheticCall
  const other = { ...owner, session: `${owner.session}-other` }
  const step = {
    toolUseId: 'tool',
    operationId: 'op',
    actionId: 'action',
    phase: 'before',
    observation: 'obs',
    geometryRevision: 1,
    grantRevision: 1,
    controlEpoch: 0,
    appIdentity: 'fixture',
    targetDigest: 'target',
  } as const
  const id = 'a'.repeat(64)
  const epoch = epochFor(dir, owner.profile, owner)
  const app = 'b'.repeat(64)
  const scope = createHash('sha256')
    .update(JSON.stringify([epoch.owner, owner.actor, owner.session, app]))
    .digest('hex')
  writeFileSync(
    join(dir, 'desktop-history.json'),
    JSON.stringify([
      {
        ...epoch,
        id,
        app,
        scope,
        revision: 1,
        duration: 3600000,
        until: Date.now() + 3600000,
      },
    ]),
    { mode: 0o600 },
  )
  const capture = vi.fn(async (check: () => void) => {
    check()
    return png()
  })
  const signal = new AbortController().signal
  for (const p of [owner, other]) {
    const store = macHistoryPorts(
      dir,
      (x) => x.session === p.session,
      () => id,
      (x) => x === 'fixture',
      () => app,
    )
    try {
      if (!store.evidence.record) throw Error('missing history recorder')
      await store.evidence.record(p, step, capture, signal)
      const rows = await store.evidence.list(p, 'tool')
      expect.soft(rows.some((x) => x.state === 'available')).toBe(p === owner)
    } finally {
      store.close()
    }
  }
  expect(capture).toHaveBeenCalledTimes(1)
})
