import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { operations } from '@agnes/code'
import * as followUpRunner from '@agnes/daemon-rpc/local/follow-up-runner'
import { createTestHost } from '@agnes/host/testkit'
import type { Actor, InferenceEvent } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../src/args.js'
import { bootLocal } from '../src/boot/local.js'
import { runPrint } from '../src/modes/print.js'
import { TuiApp } from '../src/tui/app.js'
import { FakeTerminal } from '../src/tui/terminal.js'
import { testDeps } from './boot-host.js'
import { screenOf } from './tui/harness.js'

const REQUESTER: Actor = { id: 'requester', org: 'local', role: 'owner', deptPath: [], attrs: {} }
const APPROVER: Actor = { id: 'approver', org: 'local', role: 'admin', deptPath: [], attrs: {} }

function printIo(cwd: string) {
  const stdout = new PassThrough()
  const stderr = Object.assign(new PassThrough(), { isTTY: false })
  let out = ''
  let err = ''
  stdout.on('data', (chunk: Buffer) => {
    out += String(chunk)
  })
  stderr.on('data', (chunk: Buffer) => {
    err += String(chunk)
  })
  return {
    stdout,
    stderr,
    stdin: Object.assign(Readable.from([]), { isTTY: true }),
    cwd,
    out: () => out,
    err: () => err,
  }
}

const toolCall = (): InferenceEvent[] => [
  {
    type: 'toolcall_end',
    via: 'native',
    call: {
      toolUseId: '',
      name: 'shell',
      args: { command: 'rm -rf tmp' },
      ordinal: 0,
    },
  },
  { type: 'done', reason: 'toolUse' },
]

const completion = (): InferenceEvent[] => [
  { type: 'text_delta', delta: 'approved continuation completed' },
  { type: 'done', reason: 'stop' },
]

describe('parked approval across the CLI one-shot boundary', () => {
  it('print reports the durable ticket and a reopened TUI decides it through Host/daemon/SDK/core', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agnes-resume-flow-'))
    let opens = 0
    const createHostImpl = async () => {
      const current = opens++
      return (
        await createTestHost({
          dataDir: home,
          // Without it a one-shot run refuses the unanswered approval instead of parking.
          limits: { 'approval.park': 1 },
          packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
          packages: { '@agnes/code': { operations } },
          seams: {
            approval: { ask: async () => 'unavailable' },
            principals: {
              resolve: async (_credential, surface) => (surface === 'approval' ? APPROVER : REQUESTER),
            },
          },
          script: current === 0 ? [toolCall()] : [completion()],
        })
      ).host
    }

    let first: Awaited<ReturnType<typeof bootLocal>> | undefined
    let second: Awaited<ReturnType<typeof bootLocal>> | undefined
    let app: TuiApp | undefined
    let phase = 'initial-print'
    let targetSessionId: string | undefined
    let approvalSubmitted = false
    const continuation = { started: 0, ended: 0 }
    const makeRunner = followUpRunner.createFollowUpRunner
    // Observe the real flight boundary synchronously: pushed, scheduling and the runner stay unchanged.
    const observation = vi.spyOn(followUpRunner, 'createFollowUpRunner').mockImplementation((cx, pushed) =>
      makeRunner(
        {
          ...cx,
          onPromptStart(key) {
            cx.onPromptStart?.(key)
            if (approvalSubmitted && key === targetSessionId) continuation.started += 1
          },
          onPromptEnd(key) {
            cx.onPromptEnd?.(key)
            if (approvalSubmitted && key === targetSessionId && continuation.started > 0)
              continuation.ended += 1
          },
        },
        pushed,
      ),
    )
    try {
      first = await bootLocal(parseArgs(['-p', 'clean']), testDeps(home, { createHostImpl }))
      const output = printIo(home)
      expect(await runPrint(first, parseArgs(['-p', 'clean']), output)).toBe(3)
      const match = /ticket=(\S+) session=(\S+)/.exec(output.out())
      expect(output.err()).toContain('turn ended: parked (exit 3)')
      const sessionId = match?.[2]
      expect(sessionId).toEqual(expect.any(String))
      const pending = (await first.client.approval.list(sessionId as string)).decisions.find(
        (value) => value.request.owner === 'core/tool-permission' && !value.result && !value.invalidation,
      )
      expect(pending).toBeDefined()
      expect(match?.[1]).toBe(pending?.handle.id)
      await first.close()
      first = undefined

      phase = 'reopened-boot'
      second = await bootLocal(
        parseArgs(['--resume', sessionId as string]),
        testDeps(home, { createHostImpl }),
      )
      phase = 'reopened-load'
      const session = await second.client.session.load(sessionId as string, { cwd: home })
      targetSessionId = session.id
      const term = new FakeTerminal({ columns: 100, rows: 30 })
      app = new TuiApp({ session, term, header: 'Agnes' })
      await app.start()
      await vi.waitFor(async () => expect((await screenOf(term, 100, 30)).join('\n')).toContain('Allow once'))
      // Approval keys count only after the card has sat untouched for 600 ms (approval-settle.ts).
      await new Promise((resolve) => setTimeout(resolve, 700))
      phase = 'approval-decision'
      approvalSubmitted = true
      term.feed('1')
      await vi.waitFor(async () => {
        const timeline = await session.projectUI(undefined, { surface: 'tui' })
        expect(timeline.nodes).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: 'approval',
              state: 'decided',
              decision: expect.objectContaining({ verdict: 'allowed-once' }),
            }),
          ]),
        )
      })
      await vi.waitFor(async () =>
        expect((await screenOf(term, 100, 30)).join('\n')).toContain('Allowed once'),
      )

      // A decision row alone is not a resumed tool. The reopened TUI resumes the parked turn once it
      // decides: Core services the approved continuation, settles its tool effect and finishes that
      // turn. A fresh prompt through the real SDK -> daemon -> reopened HostSession path is accepted
      // only after that run ends (one run per session; earlier it is SESSION_BUSY), and must not be
      // consumed as if it were the approval continuation.
      const tui = app
      phase = 'approved-continuation'
      await vi.waitFor(
        async () => {
          expect(continuation).toEqual({ started: 1, ended: 1 })
          const timeline = await session.projectUI(undefined, { surface: 'tui' })
          expect(timeline.nodes).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: 'tool',
                name: 'shell',
                status: expect.not.stringMatching('running'),
              }),
              expect.objectContaining({ kind: 'assistant', text: 'approved continuation completed' }),
            ]),
          )
          expect(tui.busy).toBe(false)
        },
        { timeout: 10_000 },
      )
      phase = 'fresh-prompt'
      const resumed = await session.prompt([
        { type: 'text', text: 'queued only after the approved continuation' },
      ])
      expect(resumed.reason).toBe('completed')
    } catch (error) {
      // No RPC arguments, session ids, credentials or raw error messages in failure diagnostics.
      const code = (error as { code?: unknown } | null)?.code
      console.error(
        'resume-flow phase',
        JSON.stringify({ phase, rpcCode: typeof code === 'number' ? code : null }),
      )
      throw error
    } finally {
      try {
        await app?.stop()
        await second?.close()
        await first?.close()
        rmSync(home, { recursive: true, force: true })
      } finally {
        observation.mockRestore()
      }
    }
  }, 30_000)

  it('without approval.park the unanswered approval is refused to the model and the run completes', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agnes-resume-flow-'))
    const createHostImpl = async () =>
      (
        await createTestHost({
          dataDir: home,
          packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
          packages: { '@agnes/code': { operations } },
          seams: { approval: { ask: async () => 'unavailable' } },
          script: [toolCall(), completion()],
        })
      ).host
    const booted = await bootLocal(parseArgs(['-p', 'clean']), testDeps(home, { createHostImpl }))
    try {
      const output = printIo(home)
      expect(await runPrint(booted, parseArgs(['-p', 'clean']), output)).toBe(0)
      expect(output.out()).not.toContain('parked')
      expect(output.out()).toBe('approved continuation completed\n')
      expect(output.err()).toContain('- tool shell\n')
    } finally {
      await booted.close()
      rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)
})
