import { lstatSync, mkdirSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type {
  EventEnvelope,
  RpcError,
  ShareAuditResult,
  ShareCreateResult,
  TreeUsageResult,
} from '@agnes/protocol'
import { rpcError } from '@agnes/protocol'
import { windowsHasStableAncestorDaclSync } from '@agnes/system-node'
import { expect, it, vi } from 'vitest'
import { registerSessionSharing, ShareStore } from '../src/local/methods/session-share.js'
import { openTestHost } from './host.js'

function stableTempBase(): string {
  if (process.platform !== 'win32') return tmpdir()
  const candidates = [tmpdir(), ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Temp')] : [])]
  for (const base of candidates) {
    let ok = true
    for (let p = base; ; p = dirname(p)) {
      if (lstatSync(p, { throwIfNoEntry: false }) && !windowsHasStableAncestorDaclSync(p)) {
        ok = false
        break
      }
      if (dirname(p) === p) break
    }
    if (ok) {
      mkdirSync(base, { recursive: true })
      return base
    }
  }
  return tmpdir()
}

const event = (seq: number, type: string, data: unknown): EventEnvelope =>
  ({
    seq,
    type,
    data,
    id: '01J6ZM2Q3R4S5T6V7W8X9Y0ZAB',
    ts: '2026-09-07T00:00:00Z',
    actor: { id: 'user', org: 'org', role: 'owner', deptPath: [], attrs: {} },
    origin: 'system',
    trust: 'trusted',
  }) as EventEnvelope
const tokens = { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, reasoning: 0 }
const fixtures = ['github_pat_', 'npm_', 'hf_', 'sk_live_'].map(
  (prefix) => prefix + 'SyntheticFixtureOnly'.repeat(2),
)
const rows: EventEnvelope[] = [
  event(1, 'user/message', {
    content: [
      { type: 'text', text: fixtures.slice(0, 3).join(' ') + ' sk_li' },
      { type: 'text', text: fixtures[3]!.slice(5) + ' ordinary text alice@' },
      {
        type: 'text',
        text: 'example.test at `/fixture/work`. Also `/extra/path` and https://user-fixture:x@host.test password="first last"',
      },
    ],
  }),
  event(2, 'tool/result', { details: { cacheKey: 'private-cache-location' } }),
  event(3, 'cost/ledger', { effectId: 'a', tokens }),
  event(4, 'subagent/cost', {
    childKey: 'child',
    originSessionKey: 'child',
    settlementRevision: 2,
    complete: true,
  }),
  {
    ...event(5, 'x/core/subagent-cost-detail', {
      childKey: 'child',
      originSessionKey: 'child',
      settlementRevision: 2,
      originLedgerSeq: 123,
      originCostSeq: 120,
      forkBoundarySeq: 0,
      tokens,
      treeTokens: tokens,
      billingComplete: false,
      treeBillingComplete: false,
    }),
    ignorable: true,
  },
]
function setup(store: ShareStore, local = true) {
  const ep = new LocalEndpoint({ clock: Date.now, principalId: local ? 'owner' : 'reader' })
  Object.assign(ep.conn, {
    initialized: true,
    authKind: local ? 'local' : 'jwt',
    credentialKind: local ? 'local' : 'jwt',
  })
  registerSessionSharing(ep, store, {
    workspaceRoot: () => '/fixture/work',
    extraRoots: () => ['/extra/path'],
    registry: {
      require: () =>
        ({
          session: {
            lastSeq: rows.length,
            requireVerifiedHistory: async () => {},
            scan: async (q: { type?: string | string[] }) =>
              rows.filter((r) => !q.type || q.type.includes(r.type)),
          },
        }) as never,
    },
    owner: (_method, id, call) => {
      if (id !== 's' || call.conn.principalId !== 'owner') throw rpcError('CAPABILITY_DENIED')
    },
  })
  const call = async <T>(method: string, params: unknown) => {
    return (await ep.handle({ id: 1, jsonrpc: '2.0', method: '_agnes/v1/session.' + method, params })) as {
      id: number
      jsonrpc: '2.0'
      result?: T
      error?: RpcError
    }
  }
  return { ep, call }
}
it('gates sharing by owner, returns an immutable redacted snapshot, and checks again at delivery', async () => {
  const store = new ShareStore(Date.now)
  const owner = setup(store),
    reader = setup(store, false)
  try {
    for (const [method, params] of [
      ['share.create', { sessionId: 's' }],
      ['share.audit', { sessionId: 's' }],
      ['share.revoke', { sessionId: 's', shareId: 'synthetic1' }],
    ] as const)
      expect((await reader.call(method, params)).error?.code).toBe(-32006)
    const created = await owner.call<ShareCreateResult>('share.create', { sessionId: 's' })
    expect(created.error).toBeUndefined()
    const { snapshot, token } = created.result!
    const { shareId } = snapshot
    const delivered = await reader.call('share.open', { shareId, token })
    expect(delivered.result).toEqual(snapshot)
    expect(JSON.stringify(snapshot)).toContain('ordinary text')
    for (const value of [
      ...fixtures,
      'SyntheticFixtureOnly',
      'private-cache-location',
      'alice@',
      'example.test',
      '/fixture/work',
      '/extra/path',
      'user-fixture',
      'first',
      'last',
    ])
      expect(JSON.stringify(snapshot)).not.toContain(value)
    await owner.call('share.revoke', { sessionId: 's', shareId })
    expect(reader.ep.beforeSend(delivered)).toMatchObject({ error: { code: -32006 } })
    expect((await reader.call('share.open', { shareId, token })).error?.code).toBe(-32006)
    for (const id of ['..', 'with/slash', 'with\\backslash', 'a%2Fb', 'a\0b'])
      expect((await reader.call('share.open', { shareId: id, token })).error?.code).toBe(-32006)
    const audit = await owner.call<ShareAuditResult>('share.audit', { sessionId: 's' })
    expect(audit.result?.entries.map((e) => e.action)).toEqual(['revoke', 'open', 'create'])
    expect(JSON.stringify(audit)).not.toContain(token)
    const tree = await owner.call<TreeUsageResult>('treeUsage', { sessionId: 's' })
    expect(tree.result).toMatchObject({
      treeTotals: { input: 4, output: 6 },
      byChild: { child: { settlementRevision: 2 } },
    })
  } finally {
    store.dispose()
  }
})
it('enforces byte and count quotas, TTL and source cooldown across connections', async () => {
  let now = 100
  const dir = await mkdtemp(join(stableTempBase(), 'observer-share-'))
  const limits = { count: 2, bytes: 10, totalBytes: 3 }
  const store = new ShareStore(() => now, dir, 'profile', limits)
  try {
    expect(() => store.create('s', rows, 1)).toThrow()
    const { snapshot, token } = store.create('s', [], 1)
    expect(() => store.create('s', [], 1)).toThrow()
    const reader = setup(store, false)
    for (let i = 0; i < 5; i++)
      expect(
        (await reader.call('share.open', { shareId: snapshot.shareId, token: 'a'.repeat(43) })).error?.code,
      ).toBe(-32006)
    now += 1_001
    expect(
      (await setup(store, false).call('share.open', { shareId: snapshot.shareId, token })).error?.code,
    ).toBe(-32006)
    const databasePath = join(dir, 'shares', (await readdir(join(dir, 'shares')))[0]!)
    const beforeCleanup = new DatabaseSync(databasePath, { readOnly: true })
    try {
      expect(beforeCleanup.prepare('SELECT COUNT(*) AS count FROM shares').get()?.count).toBe(1)
    } finally {
      beforeCleanup.close()
    }
    expect(store.audit('s')).toHaveLength(1)
    now += 60_001
    expect(() => store.assertShareCurrent(snapshot.shareId)).toThrow()
    const next = store.create('s', [], 100)
    store.dispose()
    const [name] = await readdir(join(dir, 'shares'))
    const database = new DatabaseSync(join(dir, 'shares', name!))
    try {
      database
        .prepare('INSERT INTO audit(session,id,at,action) VALUES(?,?,?,?)')
        .run('s', 'invalid', now, 'malformed')
    } finally {
      database.close()
    }
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const reopened = new ShareStore(() => now, dir, 'profile', limits)
    try {
      expect(reopened.open(next.snapshot.shareId, next.token, 'reader')).toEqual(next.snapshot)
      expect(JSON.stringify(reopened.audit('s'))).not.toContain('malformed')
      const evidence = new DatabaseSync(join(dir, 'shares', name!), { readOnly: true })
      try {
        const row = evidence.prepare('SELECT verifier FROM shares WHERE id=?').get(next.snapshot.shareId)
        expect(row?.verifier).toHaveLength(32)
        now += 100_001
        vi.advanceTimersByTime(60_000)
        expect(evidence.prepare('SELECT COUNT(*) AS count FROM shares').get()?.count).toBe(0)
      } finally {
        evidence.close()
      }
    } finally {
      reopened.dispose()
      vi.useRealTimers()
    }
    const count = new ShareStore(() => now, undefined, 'profile', { ...limits, count: 1, totalBytes: 100 })
    try {
      count.create('s', [], 10)
      expect(() => count.create('s', [], 10)).toThrow()
    } finally {
      count.dispose()
    }
  } finally {
    store.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32')(
  'secures restored storage and isolates corrupt or redirected storage',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'share-storage-'))
    const shares = join(dir, 'shares')
    const original = new ShareStore(Date.now, dir)
    try {
      original.create('s', [], 60)
      original.dispose()
      const [name] = await readdir(shares)
      const db = join(shares, name!)
      await chmod(shares, 0o755)
      await chmod(db, 0o644)
      const restored = new ShareStore(Date.now, dir)
      try {
        expect(restored.audit('s')).toHaveLength(1)
      } finally {
        restored.dispose()
      }
      expect((await stat(shares)).mode & 0o777).toBe(0o700)
      expect((await stat(db)).mode & 0o777).toBe(0o600)
      await writeFile(db, 'corrupt fixture')
      const corrupt = new ShareStore(Date.now, dir)
      try {
        expect(() => corrupt.audit('s')).toThrow()
      } finally {
        corrupt.dispose()
      }
      const replaceable = join(dir, 'group-writable')
      await mkdir(replaceable)
      await chmod(replaceable, 0o777)
      const unsafe = new ShareStore(Date.now, join(replaceable, 'profile'))
      try {
        expect(() => unsafe.create('s', [], 60)).toThrow()
        expect(await readdir(replaceable)).toEqual([])
      } finally {
        unsafe.dispose()
      }
      await rm(shares, { recursive: true })
      const target = join(dir, 'target')
      await mkdir(target)
      await symlink(target, shares)
      const redirected = new ShareStore(Date.now, dir)
      try {
        expect(() => redirected.create('s', [], 60)).toThrow()
        expect(await readdir(target)).toEqual([])
      } finally {
        redirected.dispose()
      }
    } finally {
      original.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  },
)
it('coalesces successful reads and preserves an unrelated lifecycle audit', () => {
  const store = new ShareStore(Date.now)
  try {
    const original = store.create('owner', [], 60)
    const other = store.create('other', [], 60)
    store.revoke('other', other.snapshot.shareId)
    for (let i = 0; i < 4100; i++) store.open(original.snapshot.shareId, original.token, 'reader')
    expect(store.audit('other').map((r) => r.action)).toEqual(['revoke', 'create'])
    expect(store.audit('owner').map((r) => r.action)).toEqual(['open', 'create'])
  } finally {
    store.dispose()
  }
})

it('restarts idle share expiry after the last embedded endpoint closes and the Host is reused', async () => {
  const home = await openTestHost({ tempBase: stableTempBase() })
  const clock = () => now
  let now = 1000
  const seed = new ShareStore(clock, home.dataDir, home.host.profile.name)
  try {
    seed.create('owner', [], 1)
  } finally {
    seed.dispose()
  }
  const [file] = await readdir(join(home.dataDir, 'shares'))
  const reader = new DatabaseSync(join(home.dataDir, 'shares', file!), { readOnly: true })
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    const first = home.endpoint({ clock, dataDir: home.dataDir })
    await first.close()
    const next = home.endpoint({ clock, dataDir: home.dataDir })
    try {
      now += 60_000
      vi.advanceTimersByTime(60_000)
      expect(reader.prepare('SELECT COUNT(*) AS n FROM shares').get()?.n).toBe(0)
    } finally {
      await next.close()
    }
  } finally {
    vi.useRealTimers()
    reader.close()
    await home.close()
  }
})
