import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setImmediate } from 'node:timers'
import { createSqliteStorage, type Host, type HostSession } from '@agnes/host'
import { type EventEnvelope, rpcError } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { handleCommand } from '../src/commands.js'
import type { SessionCommandFrame } from '../src/frames.js'
import { encodeFrame } from '../src/framing.js'
import { reviewDiff } from '../src/review-diff.js'
import { SessionReadCancellation } from '../src/session-read-cancellation.js'
import { readWorkspaceChanges } from '../src/workspace-changes.js'
import type { WorkspaceAuthority } from '../src/workspace-files.js'

const roots: string[] = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-review-'))
  roots.push(dir)
  return dir
}
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
function ledger(root: string) {
  const rows: EventEnvelope[] = []
  const add = (type: string, data: unknown, sourceEventSeqs?: number[]) => {
    const row = {
      seq: rows.length + 1,
      id: `record-${rows.length + 1}`,
      ts: '2026-10-09T00:00:00.000Z',
      type,
      data,
      origin: type.startsWith('x/') ? 'ext:agnes/tools-core' : 'core',
      trust: 'untrusted',
      lane: 'main',
      actor: { id: 'test', org: 'local', role: 'user', deptPath: [], attrs: {} },
      ...(sourceEventSeqs ? { sourceEventSeqs } : {}),
    } as EventEnvelope
    rows.push(row)
    return row
  }
  const reader: Pick<HostSession, 'key' | 'scan' | 'lastSeq'> = {
    key: 's',
    get lastSeq() {
      return rows.length
    },
    async scan(q = {}) {
      const matched = rows.filter(
        (row) =>
          (!q.type || (Array.isArray(q.type) ? q.type.includes(row.type) : q.type === row.type)) &&
          (q.fromSeq === undefined || row.seq >= q.fromSeq) &&
          (q.toSeq === undefined || row.seq <= q.toSeq),
      )
      return (q.order === 'desc' ? matched.reverse() : matched).slice(0, q.limit ?? matched.length)
    },
  }
  add('session/start', { key: 's' })
  add('turn/start', { turn: 1 })
  const effect = (
    path: string,
    before: string,
    after: string,
    options: {
      error?: boolean
      origin?: string
      status?: string
      beforeHash?: string
      turn?: number
      name?: string
      result?: boolean
      receipt?: boolean
      transformed?: boolean
      existed?: boolean
      argument?: string
      toolUseId?: string
    } = {},
  ) => {
    const turn = options.turn ?? 1,
      name = options.name ?? 'write',
      toolUseId = options.toolUseId ?? `use-${rows.length}`
    const call = add('tool/call', {
      toolUseId,
      name,
      args: { path: options.argument ?? resolve(root, path) },
      ordinal: 0,
      executionDomain: 'workspace',
      resolvedPolicy: { isReadOnly: false },
    })
    if (options.receipt !== false) {
      const receipt = add('x/agnes/tools-core/file-change', {
        version: 1,
        sessionId: 's',
        toolUseId,
        turn,
        operation: name,
        path,
        existed: options.existed ?? before !== '',
        beforeHash: options.beforeHash ?? hash(before),
        afterHash: hash(after),
        status: options.status ?? 'available',
        ...(options.status ? {} : { before, after }),
      })
      if (options.origin) receipt.origin = options.origin
    }
    if (options.result !== false)
      add(
        'tool/result',
        {
          toolUseId,
          content: [],
          isError: options.error ?? false,
          authz: { decisionId: 'actual-decision' },
          enforcement: { level: 'full', scope: ['file'] },
          ...(options.transformed ? { transformedBy: 'another-extension' } : {}),
        },
        [call.seq],
      )
    return call
  }
  return { rows, reader, add, effect }
}
const authority = { stat: async () => ({}) }
const cancelled = () => rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' })

function workspaceCommands(
  reader: ReturnType<typeof ledger>['reader'],
  root: string,
  access: WorkspaceAuthority = authority,
) {
  const workspace = { root, fs: () => access, documentReadScope: () => access.readScope }
  const session = Object.assign(Object.create(reader), {
    d: {
      workspaceInvocation: {
        run: (invoke: (view: typeof workspace) => unknown) => invoke(workspace),
      },
    },
  }) as HostSession
  const reads = new SessionReadCancellation()
  const requestId = 'workspace-read'
  const command = (method: SessionCommandFrame['method'], params: SessionCommandFrame['params']) => {
    const frame: SessionCommandFrame = {
      kind: 'command',
      sessionKey: session.key,
      requestId,
      method,
      params,
      cancellableRead: true,
    }
    const read = reads.register(frame)
    if (!read) throw new Error('read was not registered')
    return handleCommand(session, frame, {
      host: {} as Host,
      aborts: new Map(),
      readSignal: read.signal,
    }).finally(read.release)
  }
  return { command, cancel: () => reads.cancel(requestId, session.key) }
}

it.each([
  { at: 'page', abortAfterRows: 20, abortDuringBackfill: false, compact: false },
  { at: 'backfill', abortAfterRows: 500, abortDuringBackfill: true, compact: false },
  { at: 'compact backfill', abortAfterRows: 500, abortDuringBackfill: true, compact: true },
])(
  'stops SQLite history after the in-flight $at and rescans on retry',
  async ({ abortAfterRows, abortDuringBackfill, compact }) => {
    const root = temp(),
      fixture = ledger(root)
    fixture.effect('note', '', 'new\n')
    writeFileSync(join(root, 'note'), 'new\n')
    for (let i = 0; i < 498; i++) fixture.add('tool/call', { toolUseId: `unrelated-${i}` })
    const db = temp()
    const storage = createSqliteStorage({ file: join(db, 'sessions.db'), tablesDir: join(db, 'tables') })
    try {
      await storage.open(fixture.reader.key, { writerRunId: 'fixture', ttlMs: 60_000 })
      await storage.commit(fixture.reader.key, { events: fixture.rows, expectedWriterRunId: 'fixture' })
      const controller = new AbortController()
      const reason = cancelled()
      let pagingRows = 0,
        backfillRows = 0,
        fileChecks = 0,
        abortOnScan = true
      const checkedAuthority = {
        stat: async (path: string) => {
          if (basename(path) === 'note') fileChecks++
          return {}
        },
      }
      const { command, cancel } = workspaceCommands(fixture.reader, root, checkedAuthority)
      const abort = compact ? cancel : () => controller.abort(reason)
      fixture.reader.scan = async (query = {}) => {
        const rows = await storage.scan(fixture.reader.key, query)
        if (Array.isArray(query?.type)) {
          pagingRows += rows.length
          if (abortOnScan && !abortDuringBackfill && pagingRows === abortAfterRows) setImmediate(abort)
        } else if (query && !query.type) {
          backfillRows += rows.length
          if (abortOnScan && abortDuringBackfill) setImmediate(abort)
        }
        return rows
      }
      const pending = compact
        ? command('workspaceChangeSummary', { mode: 'marks' })
        : readWorkspaceChanges(fixture.reader, root, checkedAuthority, {}, controller.signal)
      const outcome = await pending.then(
        () => 'completed',
        (error: unknown) => error,
      )
      expect({ outcome, pagingRows, backfillRows, fileChecks }).toEqual({
        outcome: reason,
        pagingRows: abortAfterRows,
        backfillRows: Number(abortDuringBackfill),
        fileChecks: 0,
      })
      abortOnScan = false
      pagingRows = backfillRows = 0
      const retry = compact
        ? command('workspaceChanges', { scope: 'session' })
        : readWorkspaceChanges(fixture.reader, root, checkedAuthority, {})
      await expect(retry).resolves.toMatchObject({
        files: [{ path: 'note', freshness: 'current' }],
        unrecorded: false,
      })
      expect({ pagingRows, backfillRows, fileChecks }).toEqual({
        pagingRows: 500,
        backfillRows: 1,
        fileChecks: 3,
      })
    } finally {
      await storage.close()
    }
  },
)

it('discards a cancelled file review and stops even when the active authorization check fails', async () => {
  const root = temp(),
    fixture = ledger(root)
  for (const path of ['untouched', 'blocked', 'ready']) {
    fixture.effect(path, '', 'new\n')
    writeFileSync(join(root, path), 'new\n')
  }
  const controller = new AbortController()
  const reason = cancelled()
  const scan = vi.spyOn(fixture.reader, 'scan')
  const files: string[] = []
  let stop = true
  const checkedAuthority = {
    async stat(path: string) {
      const file = basename(path)
      if (!['ready', 'blocked', 'untouched'].includes(file)) return
      files.push(file)
      if (stop && file === 'blocked') {
        controller.abort(reason)
        throw rpcError('CAPABILITY_DENIED')
      }
    },
  }
  const outcome = await readWorkspaceChanges(
    fixture.reader,
    root,
    checkedAuthority,
    {},
    controller.signal,
  ).then(
    () => 'completed',
    (error: unknown) => error,
  )
  expect({ outcome, files }).toEqual({ outcome: reason, files: ['ready', 'ready', 'ready', 'blocked'] })
  stop = false
  scan.mockClear()
  await expect(readWorkspaceChanges(fixture.reader, root, checkedAuthority, {})).resolves.toMatchObject({
    unrecorded: false,
    files: ['ready', 'blocked', 'untouched'].map((path) => ({ path, added: 1 })),
  })
  expect(scan.mock.results).toHaveLength(3)
})

it('keeps the newer watermark cached when a completed older scan returns later', async () => {
  const root = temp(),
    fixture = ledger(root)
  fixture.effect('older', '', 'new\n')
  writeFileSync(join(root, 'older'), 'new\n')
  let unblock = () => {}
  const holding = new Promise<void>((done) => {
    unblock = done
  })
  let oldReadStarted = () => {}
  const started = new Promise<void>((done) => {
    oldReadStarted = done
  })
  const lastSeq = fixture.reader.lastSeq
  const scan = fixture.reader.scan
  const scans = vi.spyOn(fixture.reader, 'scan').mockImplementation(async (query) => {
    const rows = await scan(query)
    if (Array.isArray(query?.type) && query.toSeq === lastSeq) {
      oldReadStarted()
      await holding
    }
    return rows
  })
  const older = readWorkspaceChanges(fixture.reader, root, authority, {})
  try {
    await started
    fixture.effect('newer', '', 'new\n')
    writeFileSync(join(root, 'newer'), 'new\n')
    await expect(readWorkspaceChanges(fixture.reader, root, authority, {})).resolves.toMatchObject({
      files: [{ path: 'newer' }, { path: 'older' }],
    })
  } finally {
    unblock()
    await expect(older).resolves.toMatchObject({ toSeq: lastSeq, files: [{ path: 'older' }] })
  }
  scans.mockClear()
  await expect(readWorkspaceChanges(fixture.reader, root, authority, {})).resolves.toMatchObject({
    toSeq: fixture.reader.lastSeq,
    files: [{ path: 'newer' }, { path: 'older' }],
  })
  expect(scans).not.toHaveBeenCalled()
})

it.each(['relative', 'absolute', 'forward'])(
  'reads the same nested file for %s tool arguments',
  async (spelling) => {
    const root = temp(),
      fixture = ledger(root)
    mkdirSync(join(root, 'sub'))
    writeFileSync(join(root, 'report.md'), 'other file')
    const path = 'sub/report.md'
    const argument =
      spelling === 'relative'
        ? join('sub', 'report.md')
        : spelling === 'forward'
          ? resolve(root, path).replaceAll('\\', '/')
          : resolve(root, path)
    fixture.effect(path, '', 'actual file', { argument })
    writeFileSync(join(root, path), 'actual file')
    const result = await readWorkspaceChanges(fixture.reader, root, authority, { path })
    expect(result.selected).toMatchObject({ path, freshness: 'current' })
    expect(result.selected?.diff).toContain('actual file')
    expect(result.selected?.diff).not.toContain('other file')
  },
)

it('refuses final file symlinks where supported', async ({ skip }) => {
  const root = temp(),
    outside = temp(),
    fixture = ledger(root)
  writeFileSync(join(outside, 'private'), 'private')
  try {
    symlinkSync(join(outside, 'private'), join(root, 'escape'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      skip()
      return
    }
    throw error
  }
  fixture.effect('escape', '', 'private')
  expect((await readWorkspaceChanges(fixture.reader, root, authority, {})).files).toEqual([])
  await expect(
    readWorkspaceChanges(fixture.reader, root, authority, { path: 'escape' }),
  ).rejects.toBeDefined()
})

it.each([...(process.platform === 'win32' ? ['new file.ts'] : ['new\nfile.ts']), '设计 review.ts'])(
  'aggregates confirmed versions and fresh reads for %j',
  async (path) => {
    const root = temp(),
      fixture = ledger(root)
    fixture.effect(path, '', 'one\n')
    fixture.add('turn/start', { turn: 2 })
    fixture.effect(path, 'one\n', 'two\n', { turn: 2, name: 'edit' })
    writeFileSync(join(root, path), 'two\n')
    const list = await readWorkspaceChanges(fixture.reader, root, authority, {})
    expect(list.selected).toBeUndefined()
    const file = list.files[0]
    if (!file?.effects[0]) throw new Error('Missing file or review evidence')
    expect(file).not.toHaveProperty('diff')
    file.added = 99
    file.effects[0].decisionId = 'mutated'
    const full = await readWorkspaceChanges(fixture.reader, root, authority, { path })
    expect(full).toMatchObject({
      revision: list.revision,
      unrecorded: false,
      truncated: false,
      files: [{ path, kind: 'added', added: 1, removed: 0, freshness: 'current', basis: 'session' }],
    })
    expect(full.selected?.effects[0]?.decisionId).toBe('actual-decision')
    const revoked = {
      async stat(file: string) {
        if (file.endsWith(path)) throw new Error('File access revoked')
        return {}
      },
    }
    await expect(readWorkspaceChanges(fixture.reader, root, revoked, {})).resolves.toMatchObject({
      files: [],
      unrecorded: true,
    })
    await expect(readWorkspaceChanges(fixture.reader, root, revoked, { path })).rejects.toBeDefined()
    await expect(readWorkspaceChanges(fixture.reader, root, authority, {})).resolves.toMatchObject({
      files: full.files,
      revision: full.revision,
      unrecorded: false,
    })
    expect(full.selected?.effects).toHaveLength(2)
    expect(full.selected?.effects.every((effect) => effect.laneId === 'main')).toBe(true)
    expect(full.selected?.diff).toContain('+two\n')
    expect(full.selected?.diff).toContain(`--- a/${path.includes('\n') ? JSON.stringify(path) : path}\n`)
    const mismatched = ledger(root)
    mismatched.effect(path, '', 'two\n').lane = 'unverified-lane'
    expect(
      (await readWorkspaceChanges(mismatched.reader, root, authority, { path })).selected?.effects[0]?.laneId,
    ).toBeUndefined()
    const turn = await readWorkspaceChanges(fixture.reader, root, authority, { path, scope: 'turn' })
    expect(turn.selected).toMatchObject({ added: 1, removed: 1, basis: 'turn' })
    expect(turn.selected?.diff).toContain('-one\n')
    writeFileSync(join(root, path), 'external\n')
    if (!full.selected) throw new Error('Missing selected review')
    const changed = await readWorkspaceChanges(fixture.reader, root, authority, {
      path,
      expectedRevision: full.selected.currentRevision,
    })
    expect(changed.selected).toMatchObject({ freshness: 'changed', viewerChanged: true })
    expect(changed.selected?.diff).not.toContain('external')
    expect(changed.revision).not.toBe(full.revision)
    await expect(
      readWorkspaceChanges(
        fixture.reader,
        root,
        {
          stat: async () => {
            throw new Error('Current authority revoked')
          },
        },
        {},
      ),
    ).rejects.toBeDefined()

    fixture.effect('new-empty.txt', '', '', { turn: 2 })
    fixture.effect('existing-empty.txt', '', '', { turn: 2, existed: true })
    writeFileSync(join(root, 'new-empty.txt'), '')
    writeFileSync(join(root, 'existing-empty.txt'), '')
    const empty = await readWorkspaceChanges(fixture.reader, root, authority, { path: 'new-empty.txt' })
    expect(empty.selected).toMatchObject({
      path: 'new-empty.txt',
      kind: 'added',
      added: 0,
      removed: 0,
      diffStatus: 'available',
      freshness: 'current',
      diff: '',
    })
    expect(empty.selected?.effects).toHaveLength(1)
    expect(empty.files.map((file) => file.path)).not.toContain('existing-empty.txt')
  },
)

it('does not attribute an intervening external edit, failed call, forged receipt or transformed result', async () => {
  const root = temp(),
    fixture = ledger(root)
  fixture.effect('a', '', 'one\n')
  const edit = fixture.effect('a', 'external\n', 'two\n', { name: 'edit', toolUseId: 'shared' })
  const editResult = fixture.rows.at(-1)
  if (editResult?.type !== 'tool/result') throw new Error('Expected a tool/result for the edit')
  writeFileSync(join(root, 'a'), 'two\n')
  const wrong = fixture.effect('mismatch', '', 'UNTRUSTED\n', {
    toolUseId: 'shared',
    argument: 'other',
    result: false,
  })
  fixture.effect('mismatch', '', '', { toolUseId: 'shared', receipt: false, result: false })
  fixture.add('tool/result', editResult.data, [wrong.seq])
  writeFileSync(join(root, 'mismatch'), 'UNTRUSTED\n')
  for (const [path, options] of Object.entries({
    failed: { error: true },
    forged: { origin: 'ext:third-party' },
    invalid: { beforeHash: hash('wrong') },
    pending: { result: false },
    transformed: { transformed: true },
  })) {
    fixture.effect(path, '', 'UNTRUSTED\n', options)
    writeFileSync(join(root, path), 'UNTRUSTED\n')
  }
  const result = await readWorkspaceChanges(fixture.reader, root, authority, { path: 'a' })
  expect(result.files.map((file) => file.path)).toEqual(['a'])
  expect(result.selected).toMatchObject({ basis: 'latest-effect', added: 1, removed: 1 })
  expect(result.selected?.effects).toMatchObject([{ callSeq: edit.seq, resultSeq: edit.seq + 2 }])
  expect(result.selected?.diff).toContain('-external\n')
  expect(result.unrecorded).toBe(true)
})

it('refuses symlinks, installation home, path escapes and old parent-session effects', async () => {
  const root = temp(),
    outside = temp(),
    fixture = ledger(root)
  const home = join(root, 'home')
  mkdirSync(home)
  vi.stubEnv('AGH_HOME', home)
  for (const path of ['escape/private', 'home/credentials', '../private'])
    fixture.effect(path, '', 'PRIVATE_SENTINEL')
  writeFileSync(join(outside, 'private'), 'PRIVATE_SENTINEL')
  symlinkSync(outside, join(root, 'escape'), 'junction')
  writeFileSync(join(home, 'credentials'), 'PRIVATE_SENTINEL')
  expect((await readWorkspaceChanges(fixture.reader, root, authority, {})).files).toEqual([])
  for (const path of ['escape/private', 'home/credentials', '../private', '/etc/passwd'])
    await expect(readWorkspaceChanges(fixture.reader, root, authority, { path })).rejects.toBeDefined()
  await expect(readWorkspaceChanges(fixture.reader, home, authority, {})).rejects.toBeDefined()
  fixture.add('session/start', { key: 'child' })
  fixture.add('turn/start', { turn: 3 })
  await expect(readWorkspaceChanges(fixture.reader, root, authority, {})).resolves.toMatchObject({
    fromSeq: fixture.reader.lastSeq + 1,
    toSeq: fixture.reader.lastSeq,
    truncated: false,
    unrecorded: true,
    files: [],
  })
  expect(
    (await readWorkspaceChanges({ ...fixture.reader, key: 'child' }, root, authority, {})).files,
  ).toEqual([])
  vi.stubEnv('AGNES_HOME', home)
  await expect(readWorkspaceChanges(fixture.reader, root, authority, {})).rejects.toBeDefined()
})

it('caps history, files and text, and marks unsupported successful mutations as unrecorded', async () => {
  const root = temp(),
    fixture = ledger(root)
  const { command } = workspaceCommands(fixture.reader, root)
  fixture.effect('binary', '', '\0', { status: 'binary' })
  writeFileSync(join(root, 'binary'), '\0')
  fixture.effect('large', '', 'a'.repeat(20_000), { status: 'too-large' })
  writeFileSync(join(root, 'large'), 'a'.repeat(1024 * 1024 + 1))
  fixture.effect('unknown-shell-effect', '', '', { name: 'shell', receipt: false })
  const unavailable = await readWorkspaceChanges(fixture.reader, root, authority, {})
  expect(unavailable.unrecorded).toBe(true)
  expect(unavailable.files.map((file) => file.diffStatus).sort()).toEqual(['binary', 'too-large'])
  expect(unavailable.files.every((file) => file.added === undefined && file.removed === undefined)).toBe(true)
  expect(unavailable.files.find((file) => file.path === 'large')).toMatchObject({
    freshness: 'unavailable',
    currentRevision: expect.stringMatching(/^weak:/),
  })
  await expect(command('workspaceChangeSummary', { mode: 'count' })).resolves.toEqual({
    mode: 'count',
    count: 2,
    truncated: false,
    unrecorded: true,
  })
  for (let i = 0; i < 60; i++) {
    fixture.effect(`f${i}`, '', 'new\n')
    writeFileSync(join(root, `f${i}`), 'new\n')
  }
  const capped = await readWorkspaceChanges(fixture.reader, root, authority, {})
  expect(capped.files).toHaveLength(50)
  expect(capped.truncated).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(capped))).toBeLessThan(750 * 1024)
  const full = await command('workspaceChanges', { scope: 'session' })
  expect(full).toEqual({ ...capped, observedAt: expect.any(String) })
  const coverage = { count: 50, truncated: capped.truncated, unrecorded: capped.unrecorded }
  const count = await command('workspaceChangeSummary', { mode: 'count' })
  const marks = await command('workspaceChangeSummary', { mode: 'marks' })
  expect(count).toEqual({ mode: 'count', ...coverage })
  expect(marks).toEqual({
    mode: 'marks',
    ...coverage,
    files: capped.files.map(({ path, kind, added, removed }) => ({ path, kind, added, removed })),
  })
  const replyBytes = (result: unknown) =>
    encodeFrame({ kind: 'reply', requestId: 's1', sessionKey: fixture.reader.key, result }).byteLength
  expect(replyBytes(count)).toBe(123)
  expect(replyBytes(marks)).toBeLessThan(replyBytes(full) / 4)
  const lastResult = fixture.reader.lastSeq
  for (let i = 0; i < 498; i++)
    fixture.add('tool/call', { toolUseId: `irrelevant-${i}`, name: 'read', args: {}, ordinal: 0 })
  const window = await readWorkspaceChanges(fixture.reader, root, authority, {})
  expect(window).toMatchObject({
    fromSeq: lastResult - 1,
    truncated: true,
    unrecorded: false,
    files: [{ path: 'f59', basis: 'latest-effect', effects: [{ callSeq: lastResult - 2 }] }],
  })
  fixture.add('tool/call', { toolUseId: 'extra', name: 'read', args: {}, ordinal: 0 })
  await expect(readWorkspaceChanges(fixture.reader, root, authority, {})).resolves.toMatchObject({
    fromSeq: lastResult,
    truncated: true,
    unrecorded: false,
    files: [],
  })

  fixture.effect('outside', '', '', { name: 'shell', receipt: false })
  const boundary = fixture.effect('f0', '', 'new\n')
  for (let i = 0; i < 99; i++) fixture.effect('f1', 'new\n', 'new\n')
  fixture.effect('failed', '', '', { error: true, receipt: false })
  const limited = await readWorkspaceChanges(fixture.reader, root, authority, {})
  expect(limited).toMatchObject({
    fromSeq: boundary.seq + 1,
    truncated: true,
    unrecorded: false,
    files: [{ path: 'f0', basis: 'latest-effect', effects: [{ callSeq: boundary.seq, laneId: 'main' }] }],
  })
})

it.each([
  ['', 'one\n', 1, 0],
  ['one\n', 'two\n', 1, 1],
  ['one\n', 'one\n', 0, 0],
  ['a\nb\n', 'b\na\n', 1, 1],
  ['one', 'one\n', 1, 1],
  ['é\n', '中\n', 1, 1],
])('computes bounded read-only diffs for %j to %j', (before, after, added, removed) => {
  expect(reviewDiff('file\nname', before, after)).toMatchObject({ added, removed })
})
it('refuses a costly comparison or oversized diff rather than inventing counts', async () => {
  const root = temp(),
    fixture = ledger(root)
  const cases = [
    ['work', 'a\n'.repeat(399), 'b\n'.repeat(499)],
    ['over-work', 'a\n'.repeat(399), 'b\n'.repeat(500)],
    ['lines', '', '\n'.repeat(16_384)],
    ['over-lines', '\n', '\n'.repeat(16_384)],
    ['utf8', 'first\né\nkeep\nold\nlast', 'first\n中\nkeep\nlast'],
    ['empty', '', ''],
  ] as const
  for (const [path, before, after] of cases) {
    fixture.effect(path, before, after)
    writeFileSync(join(root, path), after)
  }
  const list = await readWorkspaceChanges(fixture.reader, root, authority, {})
  expect(list.files).toHaveLength(cases.length)
  for (const [path, before, after] of cases) {
    const summary = list.files.find((file) => file.path === path)
    if (!summary) throw new Error(`Missing summary for ${path}`)
    const { selected } = await readWorkspaceChanges(fixture.reader, root, authority, { path })
    const diff = reviewDiff(path, before, after)
    expect(selected).toStrictEqual({ ...summary, beforeRevision: hash(before), ...diff })
    if (path.startsWith('over-')) {
      expect(diff).toBeUndefined()
      expect(summary.diffStatus).toBe('diff-limit')
      expect(summary).not.toHaveProperty('added')
      expect(summary).not.toHaveProperty('removed')
    } else {
      if (!diff) throw new Error(`Missing diff for ${path}`)
      expect(summary).toMatchObject({ diffStatus: 'available', added: diff.added, removed: diff.removed })
    }
  }
  writeFileSync(join(root, 'utf8'), 'external')
  const changed = await readWorkspaceChanges(fixture.reader, root, authority, {})
  expect(changed.revision).not.toBe(list.revision)
  expect(changed.files.find((file) => file.path === 'utf8')).toMatchObject({
    freshness: 'changed',
    currentRevision: hash('external'),
    added: 1,
    removed: 2,
  })
  const base = reviewDiff('设计\nfile', 'a', '中')?.diff
  if (!base) throw new Error('Missing UTF-8 diff')
  expect(base).toContain('\\ No newline at end of file')
  const exact = `中${'x'.repeat(64 * 1024 - Buffer.byteLength(base))}`
  expect(reviewDiff('设计\nfile', 'a', exact)).toMatchObject({ added: 1, removed: 1 })
  expect(reviewDiff('设计\nfile', 'a', `${exact}x`)).toBeUndefined()
})
