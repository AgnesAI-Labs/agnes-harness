import { createHash } from 'node:crypto'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { syntheticCall } from '@agnes/cua-testkit'
import { expect, it, vi } from 'vitest'
import { desktopHistoryPorts, openDesktopHistory } from '../../src/runtime/history-store.js'
import { epochFor, home, png } from '../fixtures/history.js'

// Only the macOS provider opens this POSIX store. Windows must fail closed
// before creating a database or key, even when the caller can see the chat.
const posix = it.skipIf(typeof process.getuid !== 'function')
it.runIf(typeof process.getuid !== 'function')('refuses the history store without POSIX ownership', () => {
  const dir = home()
  expect(() => openDesktopHistory(dir, () => true)).toThrow('UNVERIFIED_HELPER')
  expect(readdirSync(dir)).toEqual([])
})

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

posix('separates history from publishing, enforces hourly limits and retires offline tickets', async () => {
  const dir = home()
  const owner = syntheticCall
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
  const store = desktopHistoryPorts(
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
    // A cancelled recapture still costs its attempt and write, but never
    // publishes the late buffer.
    const late = png()
    const controller = new AbortController()
    const pending = store.record(
      owner,
      { ...step, toolUseId: 'late' },
      async () => late,
      controller.signal,
      undefined,
      'history',
    )
    controller.abort(Error('cancelled'))
    await expect(pending).rejects.toThrow('cancelled')
    expect(late.every((byte) => byte === 0)).toBe(true)
    expect(await store.evidence.list(owner, 'late')).toMatchObject([{ state: 'failed' }])
    // History of an existing frame consumes a write, even if no new pixels
    // are requested. A duplicate slot must not spend another write.
    for (let i = 2; i < 120; i++) await record(owner, { ...step, toolUseId: `history-${i}` }, take, signal)
    await expect(record(owner, { ...step, toolUseId: 'overflow' }, take, signal)).rejects.toThrow(
      'CAPTURE_LIMIT',
    )
    expect(take).toHaveBeenCalledTimes(119)
    expect(() => store.reserve(owner, 'history')).toThrow('CAPTURE_LIMIT')
    for (let i = 1; i < 120; i++) store.reserve(owner)
  } finally {
    store.close()
  }
  const reader = openDesktopHistory(dir, () => true)
  try {
    expect(() => reader.reserve({ ...owner, lane: 'new' })).toThrow('CAPTURE_LIMIT')
    expect(() => reader.reserve({ ...owner, session: 'other', profile: 'another' })).toThrow('CAPTURE_LIMIT')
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

posix('shares a rolling device allowance and reserves both wait samples or neither', () => {
  const dir = home()
  const a = syntheticCall
  const b = { ...a, actor: 'other', profile: 'other', session: 'second' }
  const session = (id: string) =>
    desktopHistoryPorts(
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
    expect(() => first.reserve(a, 'wait')).toThrow('CAPTURE_LIMIT')
    now.mockReturnValue(start + 1000)
    for (let i = 0; i < 40; i++) second.reserve(b)
    expect(() => first.reserve(a)).toThrow('CAPTURE_LIMIT')
    now.mockReturnValue(start + 3599999)
    expect(() => second.reserve(b)).toThrow('CAPTURE_LIMIT')
    now.mockReturnValue(start + 3600000)
    for (let i = 0; i < 79; i++) first.reserve(a)
    expect(() => second.reserve(b, 'wait')).toThrow('CAPTURE_LIMIT')
    first.reserve(a)
    expect(() => second.reserve(b)).toThrow('CAPTURE_LIMIT')
    const extended = openDesktopHistory(dir, () => true, { captures: 121 })
    try {
      extended.reserve(a)
      expect(() => extended.reserve(b)).toThrow('CAPTURE_LIMIT')
    } finally {
      extended.close()
    }
    now.mockReturnValue(start + 3601000)
    second.reserve(b, 'wait')
  } finally {
    now.mockRestore()
    first.close()
    second.close()
  }
})

posix('retains old capture debt and refuses a competing SQLite writer without a partial debit', () => {
  const dir = home()
  openDesktopHistory(dir, () => true).close()
  const db = new DatabaseSync(join(dir, 'mac-history', 'history.sqlite'))
  db.exec('DROP TABLE captures; CREATE TABLE captures (session TEXT NOT NULL, at INTEGER NOT NULL)')
  const old = db.prepare('INSERT INTO captures VALUES (?,?)')
  for (let i = 0; i < 119; i++) old.run('old-scope', Date.now())
  const store = openDesktopHistory(dir, () => true)
  try {
    db.exec('BEGIN IMMEDIATE')
    expect(() => store.reserve(syntheticCall)).toThrow('RESOURCE_BUSY')
    db.exec('ROLLBACK')
    store.reserve(syntheticCall)
    expect(() => store.reserve({ ...syntheticCall, session: 'other' })).toThrow('CAPTURE_LIMIT')
    expect(
      db
        .prepare("SELECT name FROM pragma_table_info('captures')")
        .all()
        .map((row) => row.name),
    ).toEqual(['session', 'at'])
    expect(db.prepare('SELECT count(*) AS n FROM captures').get()).toMatchObject({ n: 120 })
    const reopened = openDesktopHistory(dir, () => true)
    try {
      expect(() => reopened.reserve(syntheticCall)).toThrow('CAPTURE_LIMIT')
      db.exec("UPDATE captures SET at = 0 WHERE session='old-scope'")
      reopened.reserve(syntheticCall, 2)
      expect(() => store.reserve(syntheticCall, 2)).toThrow('CAPTURE_LIMIT')
    } finally {
      reopened.close()
    }
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
    store.close()
  }
})

posix('keeps screenshot, wait and write limits independent inside the shared capture allowance', () => {
  const dir = home()
  const a = syntheticCall
  const b = { ...a, session: 'second' }
  const open = () =>
    openDesktopHistory(dir, () => true, { captures: 9, screenshots: 3, waitSamples: 2, writes: 2 })
  const first = open()
  const second = open()
  const tighter = openDesktopHistory(dir, () => true, { captures: 5, screenshots: 3 })
  const start = Date.now()
  const now = vi.spyOn(Date, 'now').mockReturnValue(start)
  try {
    first.reserve(a, 120, 'history')
    second.reserve(b, 120, 'wait')
    expect(() => first.reserve(a, 120, 'wait')).toThrow('CAPTURE_LIMIT')
    second.reserve(b, 120, 'reuse')
    expect(() => first.reserve(a, 120, 'history')).toThrow('CAPTURE_LIMIT')
    first.reserve(a)
    second.reserve(b)
    expect(() => first.reserve(a)).toThrow('CAPTURE_LIMIT')
    tighter.reserve(a, 120, 'reuse')
    now.mockReturnValue(start + 3599999)
    expect(() => second.reserve(b, 120, 'reuse')).toThrow('CAPTURE_LIMIT')
    now.mockReturnValue(start + 3600000)
    first.reserve(a, 120, 'history')
    tighter.reserve(b, 120, 'history')
    expect(() => tighter.reserve(a, 120, 'history')).toThrow('CAPTURE_LIMIT')
    tighter.reserve(a)
    second.reserve(b, 120, 'wait')
    expect(() => tighter.reserve(a)).toThrow('CAPTURE_LIMIT')
  } finally {
    now.mockRestore()
    tighter.close()
    first.close()
    second.close()
  }
})

posix('bounds sealed history across chats, rechecks concurrent saves and frees retired bytes', async () => {
  const dir = home()
  const a = syntheticCall
  const b = { ...a, session: 'second' }
  const id = 'a'.repeat(64)
  const receipt = (owner: typeof a, token: string) => ({
    ...epochFor(dir, owner.profile, owner),
    id: token,
    revision: 1,
    duration: 3600000,
    until: Date.now() + 3600000,
  })
  const other = 'c'.repeat(64)
  writeFileSync(join(dir, 'desktop-history.json'), JSON.stringify([receipt(a, id), receipt(b, other)]), {
    mode: 0o600,
  })
  const open = (token: string, limits?: Parameters<typeof desktopHistoryPorts>[5]) =>
    desktopHistoryPorts(
      dir,
      () => true,
      () => token,
      (app) => app === 'fixture',
      () => 'b'.repeat(64),
      limits,
    )
  const signal = new AbortController().signal
  const take = async () => png()
  const seed = open(id)
  try {
    await seed.record(a, step, take, signal)
  } finally {
    seed.close()
  }
  const db = new DatabaseSync(join(dir, 'mac-history', 'history.sqlite'), { readOnly: true })
  const retained = () =>
    Number(db.prepare('SELECT sum(length(pixels)) AS bytes FROM desktop_history').get()?.bytes)
  const size = retained()
  const short = open(other, { retainedBytes: 2 * size - 1 })
  const first = open(id, { retainedBytes: 2 * size })
  const second = open(other, { retainedBytes: 2 * size })
  try {
    await short.record(b, step, take, signal)
    expect(await short.evidence.list(b, 'tool')).toMatchObject([{ state: 'failed' }])
    const next = { ...step, toolUseId: 'parallel' }
    await Promise.all([first.record(a, next, take, signal), second.record(b, next, take, signal)])
    const rows = [
      ...(await first.evidence.list(a, 'parallel')),
      ...(await second.evidence.list(b, 'parallel')),
    ]
    expect(rows.map((row) => row.state).sort()).toEqual(['available', 'failed'])
    expect(retained()).toBe(2 * size)
    const skipped = vi.fn(take)
    await expect(
      second.record(b, { ...step, toolUseId: 'full' }, skipped, signal, undefined, 'history'),
    ).rejects.toThrow('RESOURCE_BUSY')
    expect(skipped).not.toHaveBeenCalled()
    await first.evidence.invalidate(a, 1)
    await second.record(b, { ...step, toolUseId: 'again' }, take, signal)
    expect(await second.evidence.list(b, 'again')).toMatchObject([{ state: 'available' }])
    for (let i = 0; i < 120; i++) second.reserve(b)
    expect(() => second.reserve(b)).toThrow('CAPTURE_LIMIT')
  } finally {
    short.close()
    first.close()
    second.close()
    db.close()
  }
})

posix('rejects a history receipt from another chat in the same profile', async () => {
  const dir = home()
  const owner = syntheticCall
  const other = { ...owner, session: `${owner.session}-other` }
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
    const store = desktopHistoryPorts(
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
