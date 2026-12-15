import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { operations, runtimes } from '@agnes/code'
import { createTestHost } from '@agnes/host/testkit'
import type { Actor, InferenceEvent } from '@agnes/protocol'
import { runHeadless } from '@agnes/sdk'
import { describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { parseArgs } from '../src/args.js'
import { bootLocal } from '../src/boot/local.js'
import { runPrint } from '../src/run-print.js'
import { testDeps } from './boot-host.js'

const presetDirs = ['../../base/presets/', '../../code/presets/'].map((p) => new URL(p, import.meta.url))
const docs: Record<string, { name: string; extends?: string }> = Object.fromEntries(
  presetDirs.flatMap((dir) =>
    readdirSync(dir)
      .filter((name) => name.endsWith('.yaml'))
      .map((name) => {
        const doc = parse(readFileSync(new URL(name, dir), 'utf8')) as { name: string; extends?: string }
        return [doc.name, doc] as const
      }),
  ),
)
docs.default = { name: 'default', extends: 'standard' }
const { base, ...product } = docs
const recipes = Object.keys(docs).filter((name) => !name.startsWith('permission-'))

const REQUESTER: Actor = { id: 'requester', org: 'local', role: 'owner', deptPath: [], attrs: {} }
const APPROVER: Actor = { id: 'approver', org: 'local', role: 'admin', deptPath: [], attrs: {} }

function printIo(cwd: string) {
  const stdout = new PassThrough()
  const stderr = Object.assign(new PassThrough(), { isTTY: false })
  let out = ''
  stdout.on('data', (chunk: Buffer) => {
    out += String(chunk)
  })
  return {
    stdout,
    stderr,
    stdin: Object.assign(Readable.from([]), { isTTY: true }),
    cwd,
    out: () => out,
  }
}

const shellCall = (command: string): InferenceEvent[] => [
  {
    type: 'toolcall_end',
    via: 'native',
    call: { toolUseId: '', name: 'shell', args: { command }, ordinal: 0 },
  },
  { type: 'done', reason: 'toolUse' },
]
const done = (text: string): InferenceEvent[] => [
  { type: 'text_delta', delta: text },
  { type: 'done', reason: 'stop' },
]

/** A real Host/daemon/SDK/core stack in an isolated home, scripted by a loopback provider. */
function stack(home: string, script: (open: number) => InferenceEvent[][]) {
  let opens = 0
  return async () =>
    (
      await createTestHost({
        dataDir: home,
        // These runs park for the approval a later client answers; without it `-p` refuses it.
        limits: { 'approval.park': 1 },
        packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
        allowed: recipes,
        packages: {
          '@agnes/base': { presets: { base: base as never } },
          '@agnes/code': { presets: product as never, runtimes, operations },
        },
        seams: {
          approval: { ask: async () => 'unavailable' },
          principals: {
            resolve: async (_credential, surface) => (surface === 'approval' ? APPROVER : REQUESTER),
          },
        },
        script: script(opens++),
      })
    ).host
}

const toolNodes = async (booted: Awaited<ReturnType<typeof bootLocal>>, sessionId: string) => {
  const session = await booted.client.session.load(sessionId, { cwd: '.' })
  return (await session.projectUI(undefined, { surface: 'tui' })).nodes
}

describe('shell approvals through the real stack', () => {
  it('refuses a hard-blocked command under full access without asking anyone', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agnes-hard-block-'))
    const createHostImpl = stack(home, () => [
      // A nonexistent device: were the block ever to regress, the command would still do no harm.
      shellCall('dd if=/dev/zero of=/dev/disk99 bs=1m count=1'),
      done('refused'),
    ])
    let booted: Awaited<ReturnType<typeof bootLocal>> | undefined
    try {
      booted = await bootLocal(parseArgs(['-p', 'clean']), testDeps(home, { createHostImpl }))
      const session = await booted.client.session.new({ cwd: home })
      await session.setYolo(true)
      expect((await session.prompt([{ type: 'text', text: 'clean up' }])).reason).toBe('completed')
      const nodes = (await session.projectUI(undefined, { surface: 'tui' })).nodes
      expect(nodes.filter((node) => node.kind === 'approval')).toEqual([])
      expect(JSON.stringify(nodes)).toContain('hard-blocked')
    } finally {
      await booted?.close()
      rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)

  it.each([
    ['print', undefined],
    ['print', 'minimal-code'],
    ['SDK', undefined],
  ] as const)(
    'records an unattended refusal through the %s entry with preset %s',
    async (entry, preset) => {
      const home = mkdtempSync(join(tmpdir(), 'agnes-unattended-'))
      const host = await stack(home, () => [shellCall('git status'), done('approval unavailable')])()
      let booted: Awaited<ReturnType<typeof bootLocal>> | undefined
      try {
        const args = parseArgs(['-p', 'status', '--mode', 'json', ...(preset ? ['--preset', preset] : [])])
        booted = await bootLocal(args, testDeps(home, { createHostImpl: async () => host }))
        let sessionId: string
        if (entry === 'print') {
          const output = printIo(home)
          expect(await runPrint(booted, args, output)).toBe(0)
          const result = JSON.parse(output.out())
          expect(result).toMatchObject({ reason: 'completed', text: 'approval unavailable' })
          sessionId = result.sessionId
        } else {
          const result = await runHeadless(booted.client, {
            cwd: home,
            input: 'status',
            unattendedApproval: 'refuse',
            write: () => {},
          })
          expect(result.reason).toBe('completed')
          sessionId = result.sessionId
        }
        const backend = host.kernel.get(sessionId)!
        expect(backend.preset.name).toBe(preset ?? 'standard')
        expect(backend.preset.permission).toBe('workspace-write')
        expect(await backend.scan({ type: 'x/core/unattended-refused', limit: 2 })).toHaveLength(1)
        const [tool] = await backend.scan({ type: 'tool/result', limit: 1 })
        expect(tool?.data).toMatchObject({ code: 'UNATTENDED_APPROVAL_REFUSED', isError: true })
      } finally {
        if (booted) await booted.close()
        else await host.close()
        rmSync(home, { recursive: true, force: true })
      }
    },
    30_000,
  )

  // The loopback provider would happily take a second step; the cap is what ends the turn.
  it.each([
    [['--max-turns', '1'], 5],
    [[], 0],
  ])(
    'agh -p %j ends a two-step turn with exit %d',
    async (extra, exit) => {
      const home = mkdtempSync(join(tmpdir(), 'agnes-max-turns-'))
      const createHostImpl = stack(home, () => [shellCall('echo hi'), done('finished')])
      let booted: Awaited<ReturnType<typeof bootLocal>> | undefined
      try {
        const argv = ['-p', 'go', '--preset', 'standard', '--permission', 'full-access', ...extra]
        booted = await bootLocal(parseArgs(argv), testDeps(home, { createHostImpl }))
        const output = printIo(home)
        expect(await runPrint(booted, parseArgs([...argv, '--mode', 'json']), output)).toBe(exit)
        expect(JSON.parse(output.out())).toMatchObject({ v: 'agnes-cli-result/v1', text: 'finished' })
      } finally {
        await booted?.close()
        rmSync(home, { recursive: true, force: true })
      }
    },
    60_000,
  )

  it('honours POSIX prefixes while PowerShell keeps approval per command', async () => {
    const windows = process.platform === 'win32'
    const home = mkdtempSync(join(tmpdir(), 'agnes-prefix-'))
    const createHostImpl = stack(home, (open) =>
      open === 0
        ? [shellCall('git status')]
        : [done('first done'), shellCall('git status -s'), done('second done')],
    )
    let first: Awaited<ReturnType<typeof bootLocal>> | undefined
    let second: Awaited<ReturnType<typeof bootLocal>> | undefined
    try {
      first = await bootLocal(parseArgs(['-p', 'status']), testDeps(home, { createHostImpl }))
      const initial = await first.client.session.new({ cwd: home })
      expect((await initial.prompt('status')).reason).toBe('parked')
      const sessionId = initial.id
      const pending = (await first.client.approval.list(sessionId)).decisions.find(
        (value) => value.request.owner === 'core/tool-permission' && !value.result,
      )
      expect(pending?.request.spec.options).not.toContain('allow_prefix_session')
      if (windows) expect(pending?.request.spec.subject).not.toHaveProperty('prefixGrant')
      else expect(pending?.request.spec.subject).toMatchObject({ prefixGrant: { tokens: ['git', 'status'] } })
      await first.close()
      first = undefined

      second = await bootLocal(parseArgs(['--resume', sessionId]), testDeps(home, { createHostImpl }))
      const session = await second.client.session.load(sessionId, { cwd: home })
      if (windows) {
        await expect(
          second.client.approval.decide({
            sessionId,
            id: pending?.handle.id as string,
            revision: pending?.revision as number,
            commandId: 'unoffered-prefix-1',
            response: { option: 'allow_prefix_session', value: null },
          }),
        ).rejects.toMatchObject({
          code: -32009,
          data: { code: 'APPROVAL_REJECTED', cause: { code: 'E_RELATION' } },
        })
        expect((await second.client.approval.sessionGrants(sessionId)).grants).toEqual([])
      }
      await second.client.approval.decide({
        sessionId,
        id: pending?.handle.id as string,
        revision: pending?.revision as number,
        commandId: 'prefix-1',
        response: { option: windows ? 'allowed-once' : 'allow_prefix_session', value: null },
      })
      await vi.waitFor(async () =>
        expect(JSON.stringify((await session.projectUI(undefined, { surface: 'tui' })).nodes)).toContain(
          'first done',
        ),
      )
      // POSIX honours the prefix; PowerShell must ask again even for the same command words.
      // The continuation may still be finishing its turn; a busy session is retried until idle.
      const next = await vi.waitFor(() => session.prompt([{ type: 'text', text: 'again' }]), {
        timeout: 15_000,
        interval: 100,
      })
      expect(next.reason).toBe(windows ? 'parked' : 'completed')
      if (windows) {
        const again = (await second.client.approval.list(sessionId)).decisions.find(
          (value) => value.request.owner === 'core/tool-permission' && !value.result && !value.invalidation,
        )
        expect(again?.handle.id).toEqual(expect.any(String))
        expect(again?.handle.id).not.toBe(pending?.handle.id)
        expect(again?.request.spec.subject).not.toHaveProperty('prefixGrant')
        await expect(
          second.client.approval.decide({
            sessionId,
            id: again?.handle.id as string,
            revision: again?.revision as number,
            commandId: 'unoffered-prefix-2',
            response: { option: 'allow_prefix_session', value: null },
          }),
        ).rejects.toMatchObject({
          code: -32009,
          data: { code: 'APPROVAL_REJECTED', cause: { code: 'E_RELATION' } },
        })
        await second.client.approval.decide({
          sessionId,
          id: again?.handle.id as string,
          revision: again?.revision as number,
          commandId: 'once-2',
          response: { option: 'allowed-once', value: null },
        })
        await vi.waitFor(async () =>
          expect(JSON.stringify((await session.projectUI(undefined, { surface: 'tui' })).nodes)).toContain(
            'second done',
          ),
        )
      }
      const decisions = (await second.client.approval.list(sessionId)).decisions
      expect(JSON.stringify((await session.projectUI(undefined, { surface: 'tui' })).nodes)).toContain(
        'second done',
      )
      expect(decisions.filter((value) => !value.result && !value.invalidation)).toEqual([])
      const grants = await second.client.approval.sessionGrants(sessionId)
      expect(grants.grants.map((grant) => grant.scope)).toEqual(
        windows ? [] : ['shell:prefix:["git","status"]'],
      )
    } finally {
      await second?.close()
      await first?.close()
      rmSync(home, { recursive: true, force: true })
    }
  }, 60_000)
})
