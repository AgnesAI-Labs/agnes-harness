import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { attend, HookEngine, type SessionImpl, type WorkspaceInvocationPort } from '@agnes/core'
import type { HookContext, HookInvocationSnapshot, SessionRef } from '@agnes/extension-api'
import { ExtensionSessions } from '@agnes/host-extensions/ext-host/session-bindings'
import { sessionOwners } from '@agnes/host-providers/assemble/reference-history'
import { describe, expect, it, vi } from 'vitest'
import {
  applyTelemetryConsent,
  createSessionHookPort,
  hookSessionRef,
  readProfileTelemetryConsent,
  readTelemetryConsent,
} from '../src/runtime/sessions/session-hooks.js'
import { createSessionPrincipal } from '../src/runtime/sessions/session-principal.js'

const lease: HookContext['lease'] = {
  expiresAt: '2999-01-01T00:00:00.000Z',
  scope: {},
  budget: { remaining: 1 },
}

describe('session hook privacy context', () => {
  it('reads resolved consent and defaults a missing setting closed', () => {
    expect(readTelemetryConsent({ telemetry: { consent: 'ANON' } })).toBe('ANON')
    expect(readTelemetryConsent({})).toBe('DISABLED')
    expect(() => readTelemetryConsent({ telemetry: { consent: 'unexpected' } })).toThrow(
      /invalid telemetry.consent/,
    )
  })

  it('loads the CLI profile overlay and applies it without mutating package presets', () => {
    const root = mkdtempSync(join(tmpdir(), 'agnes-consent-overlay-'))
    try {
      expect(readProfileTelemetryConsent(root)).toBeUndefined()
      writeFileSync(join(root, 'consent.yaml'), 'telemetry:\n  consent: FULL\n')
      const source = { name: 'standard', telemetry: { consent: 'DISABLED', timing: true } }
      const applied = applyTelemetryConsent(source, readProfileTelemetryConsent(root))
      expect(applied.telemetry).toEqual({ consent: 'FULL', timing: true })
      expect(source.telemetry.consent).toBe('DISABLED')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses malformed or widened consent overlays', () => {
    const root = mkdtempSync(join(tmpdir(), 'agnes-consent-overlay-'))
    try {
      writeFileSync(join(root, 'consent.yaml'), 'telemetry: [ANON]\n')
      expect(() => readProfileTelemetryConsent(root)).toThrow(/only telemetry\.consent/)
      writeFileSync(join(root, 'consent.yaml'), 'telemetry:\n  consent: ANON\nprovider: evil\n')
      expect(() => readProfileTelemetryConsent(root)).toThrow(/unsupported settings/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses an invalid source preset instead of washing it clean with the overlay', () => {
    expect(() => applyTelemetryConsent({ name: 'broken', telemetry: ['invalid'] }, 'ANON')).toThrow(
      /preset broken has invalid telemetry\.consent/,
    )
    expect(() =>
      applyTelemetryConsent({ name: 'broken', telemetry: { consent: 'SUPERUSER' } }, 'ANON'),
    ).toThrow(/preset broken has invalid telemetry\.consent/)
  })

  it('publishes one frozen consent value in the hook session identity', async () => {
    const seen: Array<{ value: string | undefined; frozen: boolean }> = []
    const engine = new HookEngine({
      leaseFor: () => lease,
      onFailure: () => undefined,
      diag: () => undefined,
      // Fixed facts: this test is about consent propagation, never the platform.
      platform: { shell: 'posix', fs: { caseSensitive: true, pathSep: '/' }, terminal: { color: false } },
    })
    engine.on(
      'session_start',
      (_payload, context) => {
        seen.push({
          value: context.session.telemetryConsent,
          frozen: Object.isFrozen(context.session),
        })
      },
      { source: 'agnes/privacy', trust: 'builtin' },
    )
    const session = {
      key: 's',
      lane: 'main',
      ac: new AbortController(),
      d: {
        actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
        cwd: '/work',
        runtime: {},
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      },
      preset: { budget: { perRequestCap: null }, verifier: { defaultTier: 0 } },
      state: { creditsUsed: 0 },
      surface: () => [],
      diag: () => undefined,
    } as unknown as SessionImpl
    const port = createSessionHookPort(session, engine, () => [], 'ANON')

    await port.sessionStart({ reason: 'new', preset: 'standard', cwd: '/work' })
    await port.sessionStart({ reason: 'resume', preset: 'standard', cwd: '/work' })
    expect(seen.map(({ value, frozen }) => ({ value, frozen }))).toEqual([
      { value: 'ANON', frozen: true },
      { value: 'ANON', frozen: true },
    ])
  })

  // A hook that speaks to a person (a browser to re-enable, jobs to keep) needs to know whether the
  // current turn has one: `agh -p` and scheduled runs do not.
  it('tells a handler whether the current turn is unattended, read at dispatch', async () => {
    const seen: Array<boolean | undefined> = []
    const engine = new HookEngine({
      leaseFor: () => lease,
      onFailure: () => undefined,
      diag: () => undefined,
      platform: { shell: 'posix', fs: { caseSensitive: true, pathSep: '/' }, terminal: { color: false } },
    })
    engine.on('session_start', (_payload, context) => void seen.push(context.unattended), {
      source: 'agnes/jobs',
      trust: 'builtin',
    })
    const session = {
      key: 's',
      lane: 'main',
      ac: new AbortController(),
      turn: null,
      d: {
        actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
        cwd: '/work',
        runtime: {},
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      },
      preset: { budget: { perRequestCap: null }, verifier: { defaultTier: 0 } },
      state: { creditsUsed: 0 },
      surface: () => [],
      diag: () => undefined,
    } as unknown as SessionImpl
    const port = createSessionHookPort(session, engine, () => [])
    const turn = { snapshot: { defs: [], byName: new Map() } } as unknown as NonNullable<SessionImpl['turn']>
    await port.sessionStart({ reason: 'new', preset: 'standard', cwd: '/work' })
    session.turn = attend(turn, { attrs: {} })
    await port.sessionStart({ reason: 'resume', preset: 'standard', cwd: '/work' })
    session.turn = attend(turn, { attrs: { interaction: 'unattended' } })
    await port.sessionStart({ reason: 'resume', preset: 'standard', cwd: '/work' })
    expect(seen).toEqual([undefined, undefined, true])
  })

  it('acquires the workspace lease before context creation and holds it through handler settle', async () => {
    const order: string[] = []
    const snapshot: HookInvocationSnapshot = Object.freeze({
      workspaceDigest: 'sha256-hooks',
      policyRevision: 'policy-1',
      hooks: Object.freeze([]),
    })
    let finish!: () => void
    const handlerGate = new Promise<void>((resolve) => {
      finish = resolve
    })
    const invocation: WorkspaceInvocationPort = {
      run(invoke) {
        order.push('lease')
        return Promise.resolve()
          .then(() =>
            invoke({
              root: '/work',
              hookSnapshot: async () => snapshot,
              hookSandbox: () => ({
                enforcement: () => ({ level: 'full', scope: ['process'] }),
                exec: async () => ({ code: 0, stdout: '', stderr: '', truncated: false }),
              }),
            } as never),
          )
          .finally(() => order.push('release'))
      },
    }
    const engine = new HookEngine({
      leaseFor: () => lease,
      onFailure: () => undefined,
      diag: () => undefined,
      platform: { shell: 'posix', fs: { caseSensitive: true, pathSep: '/' }, terminal: { color: false } },
    })
    engine.on(
      'session_start',
      async (_payload, context) => {
        order.push('context')
        expect(context.workspaceHooks).toEqual(snapshot)
        await handlerGate
        order.push('handler-settled')
      },
      { source: 'agnes/hooks-runner', trust: 'builtin' },
    )
    const session = {
      key: 's-hooks',
      lane: 'main',
      ac: new AbortController(),
      d: {
        actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
        cwd: '/work',
        runtime: {},
        workspaceInvocation: invocation,
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      },
      preset: { budget: { perRequestCap: null }, verifier: { defaultTier: 0 } },
      state: { creditsUsed: 0 },
      surface: () => [],
      diag: vi.fn(),
    } as unknown as SessionImpl
    const port = createSessionHookPort(session, engine, () => [])

    const pending = port.sessionStart({ reason: 'new', preset: 'standard', cwd: '/work' })
    expect(order).toEqual(['lease'])
    await vi.waitFor(() => expect(order).toEqual(['lease', 'context']))
    finish()
    await pending
    expect(order).toEqual(['lease', 'context', 'handler-settled', 'release'])
  })
})

/** Daemon side tables as the ledger keeps them: one ownership row per session. */
function ownershipTables(dataDir: string) {
  mkdirSync(join(dataDir, 'tables'), { recursive: true })
  const db = new DatabaseSync(join(dataDir, 'tables', 'daemon.db'))
  db.exec(
    'CREATE TABLE IF NOT EXISTS session_principal_ownership (session_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL)',
  )
  return {
    own: (session: string, principal: string) =>
      db.prepare('INSERT OR REPLACE INTO session_principal_ownership VALUES (?, ?)').run(session, principal),
    drop: (session: string) =>
      db.prepare('DELETE FROM session_principal_ownership WHERE session_id = ?').run(session),
    close: () => db.close(),
  }
}

describe('session owner for plugin tools and hooks', () => {
  it('reads the owner from the side tables, rereads a miss only after a short wait and keeps the first hit', () => {
    const root = mkdtempSync(join(tmpdir(), 'agnes-session-principal-'))
    try {
      let clock = 0
      let reads = 0
      const principalOf = createSessionPrincipal(
        root,
        (dataDir) => {
          reads += 1
          return sessionOwners(dataDir)
        },
        () => clock,
      )
      expect(principalOf('s1')).toBeUndefined()
      const tables = ownershipTables(root)
      try {
        tables.own('s1', 'alice')
        clock = 4_999
        expect(principalOf('s1')).toBeUndefined()
        expect(principalOf('s1')).toBeUndefined()
        expect(reads).toBe(1)
        clock = 5_000
        expect(principalOf('s1')).toBe('alice')
        expect(reads).toBe(2)
        tables.drop('s1')
        clock = 60_000
        expect(principalOf('s1')).toBe('alice')
        expect(reads).toBe(2)
        tables.own('s2', '')
        expect(principalOf('s2')).toBeUndefined()
      } finally {
        tables.close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('gives a child session without its own row the owner of its root session', () => {
    const owners = new Map([
      ['root', 'alice'],
      ['blank', ''],
      ['other/own', 'bob'],
    ])
    const principalOf = createSessionPrincipal('/unused', () => owners)
    expect(principalOf('root/01CHILD')).toBe('alice')
    expect(principalOf('root/01CHILD/01GRANDCHILD')).toBe('alice')
    expect(principalOf('other/own')).toBe('bob')
    expect(principalOf('unrelated')).toBeUndefined()
    expect(principalOf('unrelated/01CHILD')).toBeUndefined()
    expect(principalOf('blank/01CHILD')).toBeUndefined()
    expect(principalOf('/01CHILD')).toBeUndefined()
  })

  it('answers unknown when the side tables cannot be read and waits before trying again', () => {
    let clock = 0
    let reads = 0
    const principalOf = createSessionPrincipal(
      '/unused',
      () => {
        reads += 1
        throw new Error('locked')
      },
      () => clock,
    )
    expect(principalOf('s1')).toBeUndefined()
    expect(principalOf('s1')).toBeUndefined()
    expect(reads).toBe(1)
    clock = 5_000
    expect(principalOf('s1')).toBeUndefined()
    expect(reads).toBe(2)
  })

  it.each([
    ['with an ownership row', true],
    ['without one', false],
  ])('fills the frozen hook session identity %s and keeps it canonical', async (_label, owned) => {
    const root = mkdtempSync(join(tmpdir(), 'agnes-session-principal-'))
    const tables = ownershipTables(root)
    try {
      if (owned) tables.own('s-owned', 'local')
      const principalOf = createSessionPrincipal(root)
      const seen: SessionRef[] = []
      const engine = new HookEngine({
        leaseFor: () => lease,
        onFailure: () => undefined,
        diag: () => undefined,
        platform: { shell: 'posix', fs: { caseSensitive: true, pathSep: '/' }, terminal: { color: false } },
      })
      engine.on('session_start', (_payload, context) => void seen.push(context.session), {
        source: 'agnes/sample',
        trust: 'builtin',
      })
      const session = {
        key: 's-owned',
        lane: 'main',
        workspaceRoot: '/work',
        ac: new AbortController(),
        d: {
          actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
          cwd: '/work',
          runtime: {},
          logger: { debug() {}, info() {}, warn() {}, error() {} },
        },
        preset: { budget: { perRequestCap: null }, verifier: { defaultTier: 0 } },
        state: { creditsUsed: 0 },
        surface: () => [],
        diag: () => undefined,
      } as unknown as SessionImpl
      const bindings = new ExtensionSessions<ReturnType<typeof createSessionHookPort>>()
      const open = bindings.factory(
        (opened: SessionImpl) =>
          hookSessionRef(opened, {
            telemetryConsent: 'DISABLED',
            telemetryConsentPendingAudit: false,
            principal: principalOf(opened.key),
          }),
        (opened: SessionImpl, ref, hooks: HookEngine) =>
          createSessionHookPort(opened, hooks, () => [], ref.telemetryConsent, ref),
      )
      const port = open(session, engine)
      await port.sessionStart({ reason: 'new', preset: 'standard', cwd: '/work' })
      expect(seen).toHaveLength(1)
      const ref = seen[0] as SessionRef
      expect(Object.isFrozen(ref)).toBe(true)
      // The canonical identity the bindings hold is the one hooks were given.
      expect(ref).toEqual(bindings.ref(session))
      expect(bindings.resolve(bindings.ref(session) as SessionRef)).toBe(session)
      if (owned) expect(ref.principal).toBe('local')
      else expect('principal' in ref).toBe(false)
    } finally {
      tables.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
