import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { importSession } from '@agnes/bridges/convert'
import { createTestHost } from '@agnes/host/testkit'
import type { EventEnvelope } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { parseArgs } from '../src/args.js'
import { type MainIO, main } from '../src/bin.js'
import { importBatches, importFile, importInto } from '../src/commands/import.js'
import { UsageError } from '../src/errors.js'
import { TEST_LOCK, testDeps } from './boot-host.js'
import { memoryAdmission, openAdmittedSession } from './import-admission.js'

const source = (id = 'pi-cli') =>
  new TextEncoder().encode(
    [
      { type: 'session', version: 3, id, timestamp: '2026-09-07T00:00:00Z', cwd: '/old' },
      {
        type: 'message',
        id: 'm1',
        parentId: null,
        timestamp: '2026-09-07T00:00:01Z',
        message: { role: 'user', content: 'hello' },
      },
      {
        type: 'message',
        id: 'm2',
        parentId: 'm1',
        timestamp: '2026-09-07T00:00:02Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], stopReason: 'stop' },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n'),
  )

const sink = () => {
  let value = ''
  return {
    io: {
      stdout: { write: (chunk: string | Uint8Array) => (value += chunk.toString()) },
      stderr: { write: (_chunk: string | Uint8Array) => undefined },
    },
    value: () => value,
  }
}

describe('importInto (the TUI /import path)', () => {
  it('imports through a local Host, returns the new key, and refuses an unknown --from', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agnes-import-tui-'))
    const file = join(home, 'pi.jsonl')
    writeFileSync(file, source('from-tui'))
    const deps = testDeps(home, {
      createHostImpl: async () => (await createTestHost({ dataDir: home })).host,
    })
    try {
      await expect(importInto(parseArgs([]), deps, { cwd: home, env: {} }, file, 'pi')).resolves.toEqual({
        key: 'agnes:local:default:import:dm:from-tui',
      })
      await expect(importInto(parseArgs([]), deps, { cwd: home, env: {} }, file, 'vim')).rejects.toThrow(
        UsageError,
      )
      await expect(
        importInto(parseArgs([]), deps, { cwd: home, env: {} }, join(home, 'missing.jsonl')),
      ).rejects.toThrow()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('import command', () => {
  it('refuses oversized sources and non-files before reserving a target', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agnes-import-limits-'))
    try {
      const file = join(root, 'oversized.jsonl')
      writeFileSync(file, '')
      truncateSync(file, 64 * 1024 * 1024 + 1)
      const parsed = parseArgs(['import', file])
      const deps = { cwd: root, env: {}, host: {}, admission: {}, io: sink().io } as Parameters<
        typeof importFile
      >[1]
      await expect(importFile(parsed, deps)).rejects.toThrow(/E_IMPORT_TOO_LARGE/)
      await expect(importFile(parseArgs(['import', root]), deps)).rejects.toThrow(/regular file/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('is dispatched by the executable through a local Host', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agnes-import-main-'))
    const file = join(home, 'pi.jsonl')
    writeFileSync(file, source())
    const stdout = new PassThrough()
    let output = ''
    stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString()
    })
    const io: MainIO = {
      env: { AGH_HOME: home },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout,
      stderr: new PassThrough(),
      cwd: home,
      agnesVersion: '0',
    }
    try {
      await expect(
        main(['import', file], io, {
          lock: TEST_LOCK,
          createHostImpl: async () => (await createTestHost({ dataDir: home })).host,
        }),
      ).resolves.toBe(0)
      expect(output).toContain('imported 6 events into agnes:local:default:import:dm:pi-cli')
      const exported = await main(['export', 'agnes:local:default:import:dm:pi-cli'], io, {
        lock: TEST_LOCK,
        createHostImpl: async () => (await createTestHost({ dataDir: home })).host,
      })
      expect(exported).toBe(0)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('converts into a fresh host session and writes only complete turn transactions', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agnes-import-'))
    const { host } = await createTestHost({ dataDir })
    const output = sink()
    const admission = await memoryAdmission(host, dataDir)
    const key = 'agnes:local:default:import:dm:pi-cli'
    try {
      await expect(
        importFile(parseArgs(['import', 'input.jsonl']), {
          env: {},
          cwd: dataDir,
          host,
          admission,
          io: output.io,
          readFile: () => source(),
        }),
      ).resolves.toBe(0)
      expect(output.value()).toMatch(/imported 6 events into agnes:local:default:import:dm:pi-cli/)
      const session = await openAdmittedSession(host, admission, key, dataDir)
      try {
        const events = await session.scan({ limit: 20 })
        expect(events.map((event) => event.type)).toEqual([
          'session/start',
          'turn/start',
          'user/message',
          'step/start',
          'assistant/message',
          'step/end',
          'turn/end',
        ])
        expect(events.slice(1).every((event) => event.trust === 'untrusted')).toBe(true)
        expect(events[0]?.data).toMatchObject({ imported: { source: 'pi', sourceId: 'pi-cli', cwd: '/old' } })
      } finally {
        await session.close()
      }
    } finally {
      await host.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it.each([
    ['claude-code/basic.jsonl', 'abc'],
    ['codex/basic.jsonl', 'sess-1'],
  ] as const)('appends the complete %s conversion through core relation checks', async (name, id) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agnes-import-source-'))
    const { host } = await createTestHost({ dataDir })
    const bytes = readFileSync(new URL(`../../bridges/fixtures/import/${name}`, import.meta.url))
    const key = `agnes:local:default:import:dm:${id}`
    const admission = await memoryAdmission(host, dataDir)
    try {
      await expect(
        importFile(parseArgs(['import', 'input.jsonl']), {
          env: {},
          cwd: dataDir,
          host,
          admission,
          io: sink().io,
          readFile: () => bytes,
        }),
      ).resolves.toBe(0)
      const session = await openAdmittedSession(host, admission, key, dataDir)
      try {
        const events = await session.scan({ limit: 100 })
        expect(events.some((event) => event.type === 'tool/call')).toBe(true)
        expect(events.some((event) => event.type === 'tool/result')).toBe(true)
        expect(events.at(-1)?.type).toBe('turn/end')
      } finally {
        await session.close()
      }
    } finally {
      await host.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('honors an explicit key and refuses either remote-connect spelling before reading', async () => {
    let reads = 0
    const deps = {
      env: {},
      cwd: '/w',
      host: {} as never,
      admission: {} as never,
      io: sink().io,
      readFile: () => {
        reads++
        return source()
      },
    }
    await expect(importFile(parseArgs(['import', 'x', '--connect', 'unix:/s']), deps)).rejects.toBeInstanceOf(
      UsageError,
    )
    await expect(
      importFile(parseArgs(['import', 'x']), {
        ...deps,
        env: { AGNES_CONNECT: 'ws://localhost' },
      }),
    ).rejects.toBeInstanceOf(UsageError)
    expect(reads).toBe(0)
  })

  it('packs at closed-turn boundaries and appends an oversized turn as a batch of its own', () => {
    const row = (type: string): Omit<EventEnvelope, 'seq'> =>
      ({
        ts: new Date(0).toISOString(),
        id: '01J6ZM2Q3R4S5T6V7W8X9Y0ZAB',
        type,
        data: {},
        actor: { id: 'i', org: 'l', role: 'r', deptPath: [], attrs: {} },
        origin: 'import:pi',
        trust: 'untrusted',
      }) as Omit<EventEnvelope, 'seq'>
    const events = [
      ...Array.from({ length: 499 }, () => row('x/agnes/import/unmapped')),
      row('turn/start'),
      row('user/message'),
      row('turn/end'),
    ]
    expect(importBatches(events).map((batch) => batch.length)).toEqual([499, 3])
    expect(
      importBatches([
        row('x/agnes/import/unmapped'),
        row('turn/start'),
        ...Array.from({ length: 499 }, () => row('user/message')),
        row('turn/end'),
        row('x/agnes/import/unmapped'),
      ]).map((batch) => batch.length),
    ).toEqual([1, 501, 1])
  })

  it('refuses to append an import to a target that already holds a conversation', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agnes-import-existing-'))
    const { host } = await createTestHost({ dataDir })
    const deps = {
      env: {},
      cwd: dataDir,
      host,
      admission: await memoryAdmission(host, dataDir),
      io: sink().io,
    }
    try {
      await expect(
        importFile(parseArgs(['import', 'input.jsonl', '--key', 'occupied']), {
          ...deps,
          readFile: () => source('first'),
        }),
      ).resolves.toBe(0)
      await expect(
        importFile(parseArgs(['import', 'input.jsonl', '--key', 'occupied']), {
          ...deps,
          readFile: () => source('other'),
        }),
      ).rejects.toThrow(/not fresh/)
    } finally {
      await host.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  // Opening a session runs its session_start hooks, and code-mode records `x/agnes/code-mode/kernel`
  // there. The stand-in below does the same unless the opener asks for no hooks, which import must:
  // a row at seq 2 would put a native stream's body off the sequence numbers its rows point at.
  it('opens its target without session_start hooks, so both kinds of source land at seq 2', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agnes-import-hooked-'))
    const owner = { id: 'local', org: 'fixture', role: 'owner', deptPath: [], attrs: {} }
    const streams = new Map<string, string>()
    const { host } = await createTestHost({
      dataDir,
      disableSessionTitle: true,
      observer: {
        privateRoot: join(dataDir, 'outside-fixture'),
        rules: () => ({
          rulesVersion: 'v1',
          schemaVersion: 1,
          canonicalizationVersion: 'jcs-utf8-lf-v1',
          accountingVersion: 'v1',
          classificationVersion: 'v1',
          timingVersion: 'v1',
          redactionVersion: 'v1',
          toolCategories: [],
        }),
        authorize: async () => ({
          actor: owner,
          policy: {
            revision: 0,
            telemetryDisabled: false,
            destinations: [{ channel: 'otlp', destinationId: 'fixture' }],
          },
        }),
        continuity: {
          inspect: async (id) =>
            streams.has(id)
              ? { state: 'continuous', continuityId: 'fixture' }
              : { state: 'continuationRequired' },
          enroll: async (id, stream) => {
            streams.set(id, stream)
          },
          witness: async () => {},
        },
        integrityAt: async () => 'a'.repeat(64),
        fenceRequests() {},
      },
    })
    const observer = host.observerCommand,
      backend = host.observerBackend
    if (!observer || !backend) throw Error('missing actual Observer ports')
    const signal = new AbortController().signal
    const command = (
      id: string,
      operation: Parameters<NonNullable<typeof host.observerCommand>>[1],
      input: unknown,
    ) => observer(id, operation, input, { credential: 'local', signal })
    const hooked = {
      createSession: async (opts: Parameters<typeof host.createSession>[0]) => {
        const session = await host.createSession(opts)
        if (!opts.skipSessionStartHooks)
          await session.append([
            {
              type: 'x/agnes/code-mode/kernel',
              data: { alive: false },
              actor: session.d.actor,
              origin: 'system',
              trust: 'trusted',
              ignorable: true,
            },
          ])
        return session
      },
    } as unknown as typeof host
    // A native agnes export carries no import marker of its own; import records where it came from.
    const original = await host.createSession({
      key: 'agnes:local:default:import:dm:native',
      cwd: dataDir,
      skipBackgroundWriters: true,
    })
    await command(original.key, 'installRules', { rulesVersion: 'v1' })
    const old = (await command(original.key, 'activate', {
      channel: 'otlp',
      destinationId: 'fixture',
      expectedPolicyRevision: 0,
    })) as import('@agnes/protocol').ObserverGrant
    const native = new TextEncoder().encode(
      (await original.scan({ limit: 64 })).map((event) => JSON.stringify(event)).join('\n'),
    )
    const admission = await memoryAdmission(host, dataDir)
    const run = (key: string, bytes: Uint8Array) =>
      importFile(parseArgs(['import', 'input.jsonl', '--key', key]), {
        env: {},
        cwd: dataDir,
        host: hooked,
        admission,
        io: sink().io,
        readFile: () => bytes,
      })
    try {
      await expect(run('hooked', source())).resolves.toBe(0)
      await expect(run('hooked-native', native)).resolves.toBe(0)
      const restored = await openAdmittedSession(host, admission, 'hooked-native', dataDir)
      try {
        expect((await restored.scan({ fromSeq: 1, limit: 1 }))[0]?.data).toMatchObject({
          imported: {
            source: 'agnes',
            sourceId: 'agnes:local:default:import:dm:native',
            cwd: restored.d.cwd,
          },
        })
        const imported = await restored.scan({ limit: 64 })
        expect(imported[0]).toMatchObject({
          type: 'session/start',
          origin: 'system',
          trust: 'trusted',
          data: { key: 'hooked-native' },
        })
        expect(
          imported.slice(1).every((event) => event.origin === 'import:agnes' && event.trust === 'untrusted'),
        ).toBe(true)
        expect(imported.some((event) => event.type === 'x/agnes/import/unmapped')).toBe(true)
        expect(await restored.scan({ type: 'x/observer/grant', limit: 64 })).toEqual([])
        expect(await backend(restored.key, 'otlp.root', {}, signal)).toEqual({
          supported: false,
        })
        await command(restored.key, 'installRules', { rulesVersion: 'v1' })
        const enrolled = (await command(restored.key, 'enrollContinuation', {
          reason: 'import',
          expectedPolicyRevision: 0,
        })) as { streamId: string; inheritedThrough: number }
        const fresh = (await command(restored.key, 'activate', {
          channel: 'otlp',
          destinationId: 'fixture',
          expectedPolicyRevision: 0,
        })) as import('@agnes/protocol').ObserverGrant
        expect(fresh.streamId).toBe(enrolled.streamId)
        expect(fresh.streamId).not.toBe(old.streamId)
        expect(fresh.grantCut).toBeGreaterThan(enrolled.inheritedThrough)
        expect(await backend(restored.key, 'otlp.root', {}, signal)).toMatchObject({
          supported: true,
          grant: fresh,
        })
      } finally {
        await restored.close()
      }
    } finally {
      await host.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  // An export taken before chunks were kept has a hole wherever one was streamed; every row after it
  // would land one sequence early. Refused before a target is even opened, with what to do instead.
  it('refuses a native stream with a sequence hole before opening a target', async () => {
    const rows = importSession(source('holed'), { from: 'pi' }).events
    const holed = rows.map((event, index) => (index < 2 ? event : { ...event, seq: event.seq + 1 }))
    let opened = 0
    await expect(
      importFile(parseArgs(['import', 'old.jsonl', '--key', 'holed']), {
        env: {},
        cwd: tmpdir(),
        host: { createSession: async () => void opened++ } as never,
        admission: {
          reserve: async () => {
            throw new Error('must not reserve a holed native import')
          },
          activate: () => {
            throw new Error('must not activate a holed native import')
          },
        },
        io: sink().io,
        readFile: () => new TextEncoder().encode(holed.map((event) => JSON.stringify(event)).join('\n')),
      }),
    ).rejects.toThrow(/old\.jsonl line 3: .*does not follow.*re-export/)
    expect(opened).toBe(0)
  })

  it('names --key when the target session is held by another writer', async () => {
    const held = {
      createSession: async () => {
        throw Object.assign(new Error('E_WRITER_LEASE: session held by another writer'), {
          code: 'E_WRITER_LEASE',
        })
      },
    } as unknown as Parameters<typeof importFile>[1]['host']
    await expect(
      importFile(parseArgs(['import', 'input.jsonl']), {
        env: {},
        cwd: tmpdir(),
        host: held,
        admission: {
          reserve: async () => ({ binding: {} as never, reservedNew: true }),
          activate: () => undefined,
        },
        io: sink().io,
        readFile: () => source(),
      }),
    ).rejects.toThrow(/--key/)
  })
})
