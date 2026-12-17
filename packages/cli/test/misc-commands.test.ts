import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough, Readable } from 'node:stream'
import { initializeHome, readProfileTelemetryConsent } from '@agnes/host'
import { createPrivateDirectorySync, hasPrivateDaclSync } from '@agnes/system-node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../src/args.js'
import { type MainIO, main } from '../src/bin.js'
import { consentCommand } from '../src/commands/consent.js'
import { statsDeviation } from '../src/commands/stats.js'
import { toolsCommand } from '../src/commands/tools.js'
import type { BootDeps, Booted } from '../src/types.js'

// `profile trust` is the first `profile` subcommand that needs a live client, so its dispatch test
// below stubs bootDefault rather than booting a real daemon: no other test in this file calls a
// bootDefault-backed command, so mocking it here does not affect them.
const trustFixture = vi.hoisted(() => ({ calls: [] as unknown[], closed: false }))
vi.mock('../src/boot/default.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/boot/default.js')>()
  return {
    ...actual,
    bootDefault: vi.fn(async () => ({
      client: {
        async clientId() {
          return 'cli-client'
        },
        packages: {
          trustWorkspace: async (params: unknown) => {
            trustFixture.calls.push(params)
            return { hash: `sha256-${'a'.repeat(64)}` }
          },
        },
      },
      profileName: 'local-dev',
      resolvedProfileHash: null,
      bootMs: 0,
      form: 'local' as const,
      close: async () => {
        trustFixture.closed = true
      },
    })),
  }
})

const cleanup: string[] = []
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function privateHome(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(root)
  const home = join(root, 'home')
  createPrivateDirectorySync(home)
  return home
}

function deps(): BootDeps {
  const home = privateHome('agnes-misc-')
  return { env: {}, home, cwd: home, agnesVersion: '0', log: () => undefined }
}

describe('consent', () => {
  it('writes a private profile overlay and rejects unknown or extra tiers', () => {
    const d = deps()
    expect(consentCommand(parseArgs(['consent', 'ANON']), d)).toContain('ANON')
    const file = join(d.home, 'profiles', 'local-dev', 'consent.yaml')
    expect(readFileSync(file, 'utf8')).toBe('telemetry:\n  consent: ANON\n')
    expect(readProfileTelemetryConsent(join(d.home, 'profiles', 'local-dev'))).toBe('ANON')
    if (process.platform === 'win32') expect(hasPrivateDaclSync(file)).toBe(true)
    else expect(lstatSync(file).mode & 0o777).toBe(0o600)
    expect(() => consentCommand(parseArgs(['consent', 'MAYBE']), d)).toThrow(/DISABLED\|LOCAL\|ANON\|FULL/)
    expect(() => consentCommand(parseArgs(['consent', 'ANON', 'FULL']), d)).toThrow()
  })

  it('enforces stepwise FULL consent using the current profile overlay', () => {
    const d = deps()
    expect(() => consentCommand(parseArgs(['consent', 'FULL']), d)).toThrow(/cannot transition directly/)
    consentCommand(parseArgs(['consent', 'ANON']), d)
    expect(consentCommand(parseArgs(['consent', 'FULL']), d)).toContain('FULL')
  })

  it('atomically replaces rather than follows an existing consent symlink', () => {
    const d = deps()
    const profile = join(d.home, 'profiles', 'local-dev')
    mkdirSync(profile, { recursive: true })
    const outside = join(d.home, 'outside')
    chmodSync(profile, 0o700)
    symlinkSync(outside, join(profile, 'consent.yaml'))

    consentCommand(parseArgs(['consent', 'LOCAL']), d)
    expect(readFileSync(join(profile, 'consent.yaml'), 'utf8')).toContain('LOCAL')
    expect(() => readFileSync(outside, 'utf8')).toThrow()
  })

  it('is dispatched by the executable without booting a session', async () => {
    const d = deps()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let out = ''
    stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    const io: MainIO = {
      env: { AGH_HOME: d.home },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout,
      stderr,
      cwd: d.cwd,
      agnesVersion: d.agnesVersion,
    }

    expect(await main(['consent', 'ANON'], io)).toBe(0)
    expect(await main(['consent', 'FULL'], io)).toBe(0)
    expect(out).toContain('local-dev: FULL')
  })
})

describe('stats cache', () => {
  async function run(d: BootDeps, ...args: string[]) {
    const stdout = new PassThrough(),
      stderr = new PassThrough()
    let out = '',
      error = ''
    stdout.on('data', (chunk) => {
      out += chunk.toString()
    })
    stderr.on('data', (chunk) => {
      error += chunk.toString()
    })
    const code = await main(['stats', 'cache', ...args], {
      env: { AGH_HOME: d.home },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout,
      stderr,
      cwd: d.cwd,
      agnesVersion: d.agnesVersion,
    })
    return { code, out: out.trim(), error }
  }
  it('leaves an empty home untouched and validates cache-only options', async () => {
    const d = deps()
    expect(await run(d, '--json')).toMatchObject({ code: 0, out: '{}' })
    expect((await run(d)).out).toMatch(/^0 rows/)
    expect(() => lstatSync(join(d.home, 'data', 'sessions.db'))).toThrow()
    expect((await run(d, '--since', '2026-02-30T11:00:00Z')).code).toBe(2)
    expect((await run(d, '--since', 'not-a-date')).code).toBe(2)
    expect(() => parseArgs(['stats', 'deviation', '--since', '2026-01-01T00:00:00Z'])).toThrow()
  })

  it('sums tokens, isolates sessions, and follows only sent primary requests across a window', async () => {
    const d = deps()
    initializeHome(d.home)
    mkdirSync(join(d.home, 'data'), { recursive: true })
    const file = join(d.home, 'data', 'sessions.db')
    const db = new DatabaseSync(file)
    db.exec(
      'CREATE TABLE events (session_key TEXT, seq INTEGER, ts TEXT, type TEXT, lane BLOB, data TEXT, source_event_seqs TEXT, surface_op TEXT, PRIMARY KEY(session_key,seq))',
    )
    const insert = db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?,?,?)')
    let seq = 0
    const row = (
      type: string,
      data: unknown,
      refs?: number[],
      session = 'one',
      ts = '2026-11-01T01:00:00.000Z',
      lane = 'main',
    ) => {
      insert.run(
        session,
        ++seq,
        ts,
        type,
        Buffer.from(lane),
        JSON.stringify(data),
        refs ? JSON.stringify(refs) : null,
        null,
      )
      return seq
    }
    const cost = (input: number, cacheRead: number, purpose = 'inference') => ({
      purpose,
      tokens: { input, cacheRead, output: 3, cacheWrite: 2 },
      creditSource: 'gateway',
    })
    row('cost/ledger', cost(20, 80))
    row('cost/ledger', cost(10, 0))
    row('cost/ledger', cost(0, 0, 'verifier'))
    row('cost/ledger', { purpose: 'side-call' })
    row('cost/ledger', cost(50, 0), undefined, 'two')
    row('cost/ledger', cost(30, 0), undefined, 'one', '2026-10-31T23:59:00.000Z')
    const header = (prompt: string, tools: string) =>
      row('request/header', { model: 'm', prompt_prefix_hash: prompt, tool_schema_hash: tools })
    const send = (h: number, route = 'a', slot = 'primary') => {
      const intent = row('effect/intent', { kind: 'inference', slot })
      return row('request/sent', { model: { route, id: 'm' } }, [h, intent])
    }
    const first = header('old', 'initial')
    send(first)
    header('unsent', 'unchanged')
    send(first)
    send(header('verifier', 'ignored'), 'a', 'verifier')
    const changed = header('current', 'initial')
    send(changed)
    const disclosure = header('current', 'more')
    send(disclosure)
    row('x/core/compaction-end', {})
    send(header('new', 'reset'))
    send(header('switch', 'again'), 'b')
    row('request/sent', { model: { route: 'b', id: 'm' } })
    send(header('unlinked', 'not-compared'), 'b')
    db.close()
    const before = readFileSync(file)
    const result = await run(d, '--session', 'one', '--since', '2026-11-01T08:00:00+08:00', '--json')
    expect(result.code, result.error).toBe(0)
    const report = JSON.parse(result.out)
    expect(report.byPurpose.inference).toMatchObject({
      requests: 2,
      inputTokens: 30,
      outputTokens: 6,
      cacheReadTokens: 80,
      cacheWriteTokens: 4,
      cacheHitRate: 80 / 110,
    })
    expect(report.byPurpose.verifier.cacheHitRate).toBe(0)
    expect(report.byPurpose['side-call'].missingUsage).toBe(1)
    expect(report.total).toMatchObject({ requests: 4, inputTokens: 30, cacheReadTokens: 80, outputTokens: 9 })
    expect(report.prefixMutations).toMatchObject({
      count: 2,
      promptChanged: 1,
      toolsChanged: 1,
      unattributed: 1,
      details: [
        { seq: changed, promptChanged: true, toolsChanged: false },
        { seq: disclosure, promptChanged: false, toolsChanged: true },
      ],
    })
    expect((await run(d, '--session', 'two')).out).toContain('inference')
    expect(JSON.parse((await run(d, '--json')).out).total.inputTokens).toBe(110)
    expect(readFileSync(file)).toEqual(before)
    const broken = new DatabaseSync(file)
    broken.exec("UPDATE events SET data='{' WHERE type='cost/ledger'")
    broken.close()
    expect((await run(d, '--json')).code).not.toBe(0)
  })
})

describe('tools inspection', () => {
  it('passes preset fusion-x into a fresh inspection session without auto-appending a bundle', async () => {
    const newSession = vi.fn(async (_input?: Record<string, unknown>) => ({
      id: 's',
      tools: async () => ({ sessionId: 's', tools: [], resources: [] }),
    }))
    const boot = {
      client: {
        workspace: { add: vi.fn(async () => ({})) },
        session: { new: newSession },
      },
      profileName: 'local-dev',
    } as unknown as Booted

    expect(await toolsCommand(boot, parseArgs(['tools', '--preset', 'fusion-x']), '/w')).toContain('Tools:')
    expect(newSession).toHaveBeenCalledWith(expect.objectContaining({ preset: 'fusion-x' }))
    expect(newSession.mock.calls[0]?.[0]).not.toHaveProperty('bundles')

    expect(
      await toolsCommand(boot, parseArgs(['tools', '--bundle', '@agnes/fusion-x#fusion-x']), '/w'),
    ).toContain('Tools:')
    expect(newSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        preset: 'fusion-x',
        bundles: ['@agnes/fusion-x#fusion-x'],
      }),
    )
  })
})

describe('stats deviation', () => {
  it('prints zero rows without creating a database', async () => {
    const d = deps()
    expect(await statsDeviation(parseArgs(['stats', 'deviation']), d)).toMatch(/^0 rows/)
    expect(await statsDeviation(parseArgs(['stats', 'deviation', '--json']), d)).toBe('[]')
  })

  it('groups stored deviations and uses request counts as denominators', async () => {
    const d = deps()
    const data = join(d.home, 'data')
    mkdirSync(data)
    const db = new DatabaseSync(join(data, 'sessions.db'))
    db.exec('CREATE TABLE events (ts TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL)')
    const insert = db.prepare('INSERT INTO events VALUES (?, ?, ?)')
    for (const row of [
      ['request/header', { model: 'flash' }],
      ['request/header', { model: 'flash' }],
      ['format/deviation', { model: 'flash', rule: 'inline', parserVersion: '1' }],
      ['format/deviation', { model: 'flash', rule: 'inline', parserVersion: '1' }],
      ['format/deviation', { model: 'orphan', responseModel: 'actual', rule: 'think', parserVersion: '2' }],
    ] as const)
      insert.run('2026-09-11T00:00:00.000Z', row[0], JSON.stringify(row[1]))
    db.close()

    const json = JSON.parse(await statsDeviation(parseArgs(['stats', 'deviation', '--json']), d)) as Array<
      Record<string, unknown>
    >
    expect(json).toEqual([
      {
        model: 'flash',
        rule: 'inline',
        parserVersion: '1',
        count: 2,
        requests: 2,
        rate: 1,
      },
      {
        model: 'orphan',
        responseModel: 'actual',
        rule: 'think',
        parserVersion: '2',
        count: 1,
        requests: 0,
        rate: 0,
      },
    ])
    expect(await statsDeviation(parseArgs(['stats', 'deviation']), d)).toContain('2/2\t100.00%')
  })

  it('treats a pre-ledger database as empty but surfaces corrupt event JSON', async () => {
    const d = deps()
    const data = join(d.home, 'data')
    mkdirSync(data)
    let db = new DatabaseSync(join(data, 'sessions.db'))
    db.exec('CREATE TABLE old_schema (value TEXT)')
    db.close()
    expect(await statsDeviation(parseArgs(['stats', 'deviation']), d)).toBe('0 rows')

    rmSync(join(data, 'sessions.db'))
    db = new DatabaseSync(join(data, 'sessions.db'))
    db.exec('CREATE TABLE events (ts TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL)')
    db.prepare('INSERT INTO events VALUES (?, ?, ?)').run('2026-09-11', 'format/deviation', '{')
    db.close()
    await expect(statsDeviation(parseArgs(['stats', 'deviation']), d)).rejects.toThrow()
  })
})

describe('profile list', () => {
  it('is dispatched by the executable without booting a session', async () => {
    const home = privateHome('agnes-profile-list-')
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let out = ''
    stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    const io: MainIO = {
      env: { AGH_HOME: home },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout,
      stderr,
      cwd: home,
      agnesVersion: '0',
    }

    expect(await main(['profile', 'list'], io)).toBe(0)
    expect(out).toContain('local-dev\t(builtin template)')
  })
})

describe('profile inspect', () => {
  it('returns UsageError when no profile name is provided', async () => {
    const home = privateHome('agnes-profile-inspect-no-name-')
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let out = ''
    stderr.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    const io: MainIO = {
      env: { AGH_HOME: home },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout,
      stderr,
      cwd: home,
      agnesVersion: '0',
    }

    expect(await main(['profile', 'inspect'], io)).not.toBe(0)
    expect(out).toContain('profile inspect requires a profile name')
  })

  it('prints short summary when inspecting a profile without --resolved', async () => {
    const home = privateHome('agnes-profile-inspect-')
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let out = ''
    stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    const io: MainIO = {
      env: { AGH_HOME: home },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout,
      stderr,
      cwd: home,
      agnesVersion: '0',
    }

    expect(await main(['profile', 'inspect', 'local-dev'], io)).toBe(0)
    expect(out).toContain('local-dev')
    expect(out).toContain('dataDir')
    expect(() => JSON.parse(out)).toThrow()
  })

  it('prints resolved profile as JSON when --resolved is provided', async () => {
    const home = privateHome('agnes-profile-inspect-resolved-')
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let out = ''
    stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    const io: MainIO = {
      env: { AGH_HOME: home },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout,
      stderr,
      cwd: home,
      agnesVersion: '0',
    }

    expect(await main(['profile', 'inspect', 'local-dev', '--resolved'], io)).toBe(0)
    const parsed = JSON.parse(out)
    expect(parsed.name).toBe('local-dev')
    expect(typeof parsed.hash).toBe('string')
    expect(typeof parsed.dataDir).toBe('string')
  })
})

describe('profile trust', () => {
  afterEach(() => {
    trustFixture.calls.length = 0
    trustFixture.closed = false
  })

  it('returns UsageError when no deploy directory is provided', async () => {
    const home = privateHome('agnes-profile-trust-no-arg-')
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let out = ''
    stderr.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    const io: MainIO = {
      env: { AGH_HOME: home },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout,
      stderr,
      cwd: home,
      agnesVersion: '0',
    }

    expect(await main(['profile', 'trust'], io)).not.toBe(0)
    expect(out).toContain('profile trust requires a deploy directory')
    // Never boots when the argument is missing: the check happens before bootDefault runs.
    expect(trustFixture.calls).toEqual([])
  })

  it('boots a client, resolves the profile, and dispatches to profileTrust', async () => {
    const home = privateHome('agnes-profile-trust-')
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let out = ''
    stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    const io: MainIO = {
      env: { AGH_HOME: home, AGNES_PROFILE: 'enterprise' },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout,
      stderr,
      cwd: home,
      agnesVersion: '0',
    }

    const deployDir = join(home, 'deploy', 'xinwei')
    expect(await main(['profile', 'trust', deployDir], io)).toBe(0)
    expect(out).toBe(`trusted ${deployDir} (hash sha256-${'a'.repeat(64)}) for profile enterprise\n`)
    expect(trustFixture.calls).toEqual([
      {
        profile: 'enterprise',
        clientId: 'cli-client',
        commandId: expect.any(String),
        deployDir,
      },
    ])
    expect(trustFixture.closed).toBe(true)
  })

  it('resolves a relative deploy directory against cwd before dispatching to the client', async () => {
    const home = privateHome('agnes-profile-trust-relative-')
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const io: MainIO = {
      env: { AGH_HOME: home, AGNES_PROFILE: 'enterprise' },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout,
      stderr,
      cwd: home,
      agnesVersion: '0',
    }

    expect(await main(['profile', 'trust', './deploy/xinwei'], io)).toBe(0)
    const expectedDeployDir = join(home, 'deploy/xinwei')
    expect(trustFixture.calls).toEqual([
      {
        profile: 'enterprise',
        clientId: 'cli-client',
        commandId: expect.any(String),
        deployDir: expectedDeployDir,
      },
    ])
  })

  it('resolves a relative deploy directory against an explicit --cwd flag, not the process cwd', async () => {
    // A real `agnes profile trust deploy/x --cwd <dir>` run surfaced this: the process's actual
    // cwd and the --cwd flag's value can differ, and only the flag should win (matching every
    // other command in bin.ts, e.g. the `package`/`doctor` --cwd handling).
    const home = privateHome('agnes-profile-trust-explicit-cwd-')
    const explicitCwd = mkdtempSync(join(tmpdir(), 'agnes-profile-trust-explicit-cwd-target-'))
    cleanup.push(explicitCwd)
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const io: MainIO = {
      env: { AGH_HOME: home, AGNES_PROFILE: 'enterprise' },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout,
      stderr,
      cwd: home,
      agnesVersion: '0',
    }

    expect(await main(['profile', 'trust', './deploy/xinwei', '--cwd', explicitCwd], io)).toBe(0)
    const expectedDeployDir = join(explicitCwd, 'deploy/xinwei')
    expect(trustFixture.calls).toEqual([
      {
        profile: 'enterprise',
        clientId: 'cli-client',
        commandId: expect.any(String),
        deployDir: expectedDeployDir,
      },
    ])
  })

  it('resolves a relative --cwd against the invocation cwd before any command sees it', async () => {
    // A real `agnes --cwd . -p ...` run surfaced this: the raw "." reached the daemon, which resolved
    // it against its own working directory and answered WORKSPACE_INVALID; `sessions list --cwd .`
    // silently listed nothing for the same reason.
    const home = privateHome('agnes-relative-cwd-')
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const io: MainIO = {
      env: { AGH_HOME: home, AGNES_PROFILE: 'enterprise' },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout,
      stderr,
      cwd: home,
      agnesVersion: '0',
    }

    expect(await main(['profile', 'trust', './deploy/xinwei', '--cwd', 'target'], io)).toBe(0)
    expect(trustFixture.calls).toEqual([
      {
        profile: 'enterprise',
        clientId: 'cli-client',
        commandId: expect.any(String),
        deployDir: join(home, 'target', 'deploy/xinwei'),
      },
    ])
  })
})
