import { resolve } from 'node:path'
import type { HookContext, ToolDef } from '@agnes/extension-api'
import type { ExtensionAPI } from '@agnes/extension-api/host'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import {
  HARNESS_TURN_RESUME,
  HARNESS_TURN_TASKS,
  HARNESS_TURN_WAIT,
  type HarnessTaskHeader,
  readHarnessSectionText,
} from '@agnes/protocol/minimal-harness'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../../testkit/tool-context.js'
import { createJobsExtension } from '../../src/index.js'
import { createStopTool, minJobHooks } from '../../src/min/index.js'
import { runShellJob } from '../../src/min/shell.js'
import { minTasksFor } from '../../src/min/tasks.js'
import { ShellJobs } from '../../src/registry.js'
import { drivenProcesses, textOf } from './processes.js'

// What the minimal-harness jobs extension hands Core: the session's shell and one report per ended
// background task as reserved live-note sections, and what to do when the model ends its message
// while tasks still run.

afterEach(() => vi.useRealTimers())

const SHELL = { id: 'harness-context:shell', order: 0, content: 'bash', delivery: 'live-note' }
const STOPPING = { turn: 1, step: 4, proposedReason: 'completed' as const }

function setup(sessionKey: string) {
  vi.useFakeTimers()
  const jobs = new ShellJobs()
  const tasks = minTasksFor(jobs)
  const tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey, timeoutMs: 1_800_000 })
  const procs = drivenProcesses(tool)
  const hooks = minJobHooks(jobs)
  let calls = 0
  const call = () => ({ ...tool, session: { ...tool.session, toolUseId: `call-${++calls}` } })
  const at = (o: { unattended?: boolean; shell?: 'posix' | 'powershell' } = {}) =>
    ({
      session: tool.session,
      signal: new AbortController().signal,
      platform: { shell: o.shell ?? 'posix' },
      ...(o.unattended === false ? {} : { unattended: true }),
    }) as unknown as HookContext
  return {
    jobs,
    tasks,
    tool,
    procs,
    hooks,
    at,
    background: (command: string) => runShellJob(tasks, { command, background: true }, call()),
    /** A command the model waits on for `seconds`, which then moves to the background. */
    async timedOut(command: string, seconds = 1) {
      const pending = runShellJob(tasks, { command, timeout: seconds }, call())
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(seconds * 1000)
      return pending
    },
    foreground: (command: string) => runShellJob(tasks, { command }, call()),
    context: async (o?: Parameters<typeof at>[0]) => hooks.context({} as never, at(o)),
    stopping: async (o?: Parameters<typeof at>[0]) => hooks.turn_stopping(STOPPING, at(o)),
    stop: (id: string) => createStopTool(jobs).execute({ id }, tool),
  }
}

const sectionIds = (result: Awaited<ReturnType<ReturnType<typeof setup>['context']>>) =>
  (result?.sections ?? []).map((section) => section.id)

describe('minimal-harness context hook', () => {
  it("states the interpreter the session's commands run under, on every request", async () => {
    const h = setup('shell')
    try {
      expect(await h.context()).toEqual({ refreshOnRequest: true, sections: [SHELL] })
      expect(await h.context({ shell: 'powershell' })).toEqual({
        refreshOnRequest: true,
        sections: [{ ...SHELL, content: 'pwsh' }],
      })
      // A session whose sandbox has no bash is told what sh lacks.
      const open = h.tool.sandbox.openProcess!
      h.tool.sandbox.openProcess = async (request) => {
        if (request.argv[0] === 'bash')
          throw Object.assign(new Error('spawn bash ENOENT'), { code: 'ENOENT' })
        return open(request)
      }
      await h.background('true')
      expect(await h.context()).toEqual({
        refreshOnRequest: true,
        sections: [{ ...SHELL, content: 'sh (no bash here: no [[ ]], arrays, ${var//a/b} or `time`)' }],
      })
    } finally {
      await h.tasks.dispose()
    }
  })

  it('reports each ended background task, with its output, and never one a tool result showed', async () => {
    const h = setup('reports')
    try {
      await h.background('make world')
      await h.background('make check')
      await h.background('serve')
      const log = (id: string) => h.tasks.findTask(h.tool, id)?.logPath
      const started = (id: string) => h.tasks.findTask(h.tool, id)?.startedAt
      // Nothing is reported while the tasks run.
      expect(await h.context()).toEqual({ refreshOnRequest: true, sections: [SHELL] })
      h.procs[0]!.emit('compiling\n')
      h.procs[0]!.emit('warning: unused\n', 'stderr')
      h.procs[0]!.emit('built\n')
      await vi.advanceTimersByTimeAsync(3_000)
      void h.procs[0]!.end(0)
      await vi.advanceTimersByTimeAsync(0)
      const first = {
        id: 'harness-task:t1',
        order: 0,
        content: `{"id":"t1","status":"exited","exit":0,"seconds":3,"started":${started('t1')}}\ncommand: make world\ncompiling\nwarning: unused\nbuilt\n[full output: ${log('t1')}]`,
        delivery: 'live-note',
      }
      expect(await h.context()).toEqual({ refreshOnRequest: true, sections: [SHELL, first] })
      // The model read how these ended: a stop, and a command that finished within its own call.
      expect(textOf(await h.stop('t3'))).toMatch(/^stopped t3 \(command: serve\) after 3s\n\[full output: /)
      const foreground = h.foreground('ls')
      await vi.advanceTimersByTimeAsync(0)
      void h.procs[3]!.end(0)
      await vi.advanceTimersByTimeAsync(0)
      expect((await foreground).details).toMatchObject({ status: 'completed', exitCode: 0 })
      expect(await h.context()).toEqual({ refreshOnRequest: true, sections: [SHELL, first] })
      // A task that fails is reported with its status; the earlier report is still returned.
      h.procs[1]!.emit('1 test failed\n')
      await vi.advanceTimersByTimeAsync(2_000)
      void h.procs[1]!.end(2)
      await vi.advanceTimersByTimeAsync(0)
      const second = {
        id: 'harness-task:t2',
        order: 0,
        content: `{"id":"t2","status":"exited","exit":2,"seconds":5,"started":${started('t2')}}\ncommand: make check\n1 test failed\n[full output: ${log('t2')}]`,
        delivery: 'live-note',
      }
      expect(await h.context()).toEqual({ refreshOnRequest: true, sections: [SHELL, first, second] })
      expect(await h.context()).toEqual({ refreshOnRequest: true, sections: [SHELL, first, second] })
    } finally {
      await h.tasks.dispose()
    }
  })

  it('reports a command that timed out into the background, and names the signal that ended a task', async () => {
    const h = setup('signal')
    try {
      const moved = await h.timedOut('sleep 3; echo done', 1)
      expect(textOf(moved)).toMatch(/^\[still running after 1s; now background task t1\. /)
      h.procs[0]!.emit('done\n')
      await vi.advanceTimersByTimeAsync(2_000)
      void h.procs[0]!.end(0)
      await vi.advanceTimersByTimeAsync(0)
      const report = (await h.context())?.sections?.[1]
      expect(report).toMatchObject({ id: 'harness-task:t1', order: 0, delivery: 'live-note' })
      expect(readHarnessSectionText(report?.content ?? '')).toEqual({
        header: {
          id: 't1',
          status: 'exited',
          exit: 0,
          seconds: 3,
          started: h.tasks.findTask(h.tool, 't1')?.startedAt as number,
        } satisfies HarnessTaskHeader,
        body: `command: sleep 3; echo done\ndone\n[full output: ${h.tasks.findTask(h.tool, 't1')?.logPath}]`,
      })
      // The Host reports a process a signal ended with no code of its own.
      await h.background('sleep 100')
      h.procs[1]!.exit({ code: null, signal: 'SIGKILL' })
      await vi.advanceTimersByTimeAsync(0)
      expect(readHarnessSectionText((await h.context())?.sections?.[2]?.content ?? '')?.header).toEqual({
        id: 't2',
        status: 'exited',
        exit: 137,
        signal: 'SIGKILL',
        seconds: 0,
        started: h.tasks.findTask(h.tool, 't2')?.startedAt,
      })
      // A process the Host lost track of ended with a status nobody knows.
      await h.background('lost')
      h.procs[2]!.exit({ code: null })
      await vi.advanceTimersByTimeAsync(0)
      expect(readHarnessSectionText((await h.context())?.sections?.[3]?.content ?? '')?.header).toEqual({
        id: 't3',
        status: 'exited',
        exit: 'unknown',
        seconds: 0,
        started: h.tasks.findTask(h.tool, 't3')?.startedAt,
      })
    } finally {
      await h.tasks.dispose()
    }
  })

  it('keeps the report within the last 4,096 bytes and 100 lines of output, and the newest 16 tasks', async () => {
    const h = setup('bounds')
    try {
      await h.background('yes')
      h.procs[0]!.emit(`${'x'.repeat(63)}\n`.repeat(200))
      void h.procs[0]!.end(0)
      await vi.advanceTimersByTimeAsync(0)
      const body = readHarnessSectionText((await h.context())?.sections?.[1]?.content ?? '')?.body ?? ''
      const [command, ...rest] = body.split('\n')
      expect(command).toBe('command: yes')
      // The last 4,096 bytes begin on a line boundary the cut cannot know of, so that line goes too:
      // 63 whole lines of 64 bytes. The last line names the file with all of it.
      expect(rest.slice(0, -1)).toEqual(Array.from({ length: 63 }, () => 'x'.repeat(63)))
      expect(rest.at(-1)).toMatch(/^\[full output: .*t1\.log\]$/)
      await h.background('seq 500')
      h.procs[1]!.emit(Array.from({ length: 500 }, (_, i) => `${i}\n`).join(''))
      void h.procs[1]!.end(0)
      await vi.advanceTimersByTimeAsync(0)
      const lines = (
        readHarnessSectionText((await h.context())?.sections?.[2]?.content ?? '')?.body ?? ''
      ).split('\n')
      expect(lines.slice(1, -1)).toEqual(Array.from({ length: 100 }, (_, i) => String(400 + i)))
      // Eighteen more end, oldest first; the sixteen that ended last are reported.
      for (let i = 0; i < 18; i++) {
        await h.background(`job ${i}`)
        await vi.advanceTimersByTimeAsync(1_000)
        void h.procs[2 + i]!.end(0)
        await vi.advanceTimersByTimeAsync(0)
      }
      const result = await h.context()
      expect(sectionIds(result)).toEqual([
        'harness-context:shell',
        ...Array.from({ length: 16 }, (_, i) => `harness-task:t${5 + i}`),
      ])
      for (const section of result?.sections ?? []) {
        expect(section.id.length).toBeLessThanOrEqual(64)
        expect(section.content.length).toBeLessThanOrEqual(65_536)
      }
    } finally {
      await h.tasks.dispose()
    }
  })
})

describe('minimal-harness turn_stopping hook', () => {
  const CLOSING =
    'This run ends with your final message. Use stop on a task that should not outlive it or that will never end, then give your final message.'
  const AWAITED =
    'you were waiting for it. When you end your message the run waits for it and you get its result.'
  const BACKGROUND =
    'started in the background. It keeps running after your final message, and its result will not reach you.'
  /** The note listing tasks: the reserved first line, then the reference text. */
  const listing = (...lines: string[]) => ({
    action: 'continue',
    note: `${HARNESS_TURN_TASKS}\nStill running:\n${lines.join('\n')}\n${CLOSING}`,
  })
  const WAIT = { action: 'continue', note: HARNESS_TURN_WAIT }
  const RESUME = { action: 'continue', note: HARNESS_TURN_RESUME }

  it('lists each running task once, then waits for a command the model was waiting on, and resumes for its report', async () => {
    const h = setup('order')
    try {
      // Nothing runs: the turn ends.
      expect(await h.stopping()).toEqual({ action: 'stop' })
      await h.timedOut('make world', 1)
      await h.background('python3 -m http.server 8080')
      await vi.advanceTimersByTimeAsync(7_000)
      // Both kinds of task are listed first, once, each with what ending the message means for it.
      expect(await h.stopping()).toEqual(
        listing(
          `- t1 (command: make world), running for 8 s: ${AWAITED}`,
          `- t2 (command: python3 -m http.server 8080), running for 7 s: ${BACKGROUND}`,
        ),
      )
      // Only the next end of message waits for the command the model was waiting on: the turn is
      // held however often Core asks.
      for (let i = 0; i < 3; i++) expect(await h.stopping()).toEqual(WAIT)
      void h.procs[0]!.end(0)
      await vi.advanceTimersByTimeAsync(0)
      // It has ended and its report has not been handed to Core: back to the model.
      expect(await h.stopping()).toEqual(RESUME)
      expect(sectionIds(await h.context())).toEqual(['harness-context:shell', 'harness-task:t1'])
      // The task started in the background was listed and is not waited for.
      expect(await h.stopping()).toEqual({ action: 'stop' })
      expect(await h.stopping()).toEqual({ action: 'stop' })
    } finally {
      await h.tasks.dispose()
    }
  })

  it('resumes for an unread report before anything else, whatever started the task, and once per task', async () => {
    const h = setup('resume')
    try {
      await h.timedOut('first', 1)
      void h.procs[0]!.end(0)
      await vi.advanceTimersByTimeAsync(0)
      // The context hook has returned the report before the model ended its message.
      expect(sectionIds(await h.context())).toEqual(['harness-context:shell', 'harness-task:t1'])
      expect(await h.stopping()).toEqual({ action: 'stop' })
      // A task started in the background ends unread while another still runs unlisted: the report
      // comes first, the list after it.
      await h.background('second')
      await h.background('third')
      void h.procs[1]!.end(1)
      await vi.advanceTimersByTimeAsync(0)
      expect(await h.stopping()).toEqual(RESUME)
      // Asked again before any request was built: once per task.
      expect(await h.stopping()).toEqual(listing(`- t3 (command: third), running for 0 s: ${BACKGROUND}`))
      expect(await h.stopping()).toEqual({ action: 'stop' })
      expect(sectionIds(await h.context())).toEqual([
        'harness-context:shell',
        'harness-task:t1',
        'harness-task:t2',
      ])
    } finally {
      await h.tasks.dispose()
    }
  })

  it('neither waits nor resumes for a task the model stopped', async () => {
    const h = setup('stopped')
    try {
      await h.timedOut('sleep 1000', 1)
      expect(await h.stopping()).toEqual(listing(`- t1 (command: sleep 1000), running for 1 s: ${AWAITED}`))
      expect(await h.stopping()).toEqual(WAIT)
      expect(textOf(await h.stop('t1'))).toMatch(/^stopped t1 /)
      expect(await h.stopping()).toEqual({ action: 'stop' })
      expect(sectionIds(await h.context())).toEqual(['harness-context:shell'])
      // A task that was stopped before it was listed is not listed.
      await h.background('sleep 100')
      await h.stop('t2')
      expect(await h.stopping()).toEqual({ action: 'stop' })
    } finally {
      await h.tasks.dispose()
    }
  })

  it('in a turn somebody attends, resumes for an unread report and otherwise ends the turn', async () => {
    const h = setup('attended')
    try {
      await h.timedOut('make world', 1)
      await h.background('python3 -m http.server 8080')
      // No list and no wait: the session goes on after the message.
      expect(await h.stopping({ unattended: false })).toEqual({ action: 'stop' })
      void h.procs[0]!.end(0)
      await vi.advanceTimersByTimeAsync(0)
      expect(await h.stopping({ unattended: false })).toEqual(RESUME)
      expect(await h.stopping({ unattended: false })).toEqual({ action: 'stop' })
      // The same session unattended lists what still runs.
      expect(await h.stopping()).toEqual(
        listing(`- t2 (command: python3 -m http.server 8080), running for 0 s: ${BACKGROUND}`),
      )
    } finally {
      await h.tasks.dispose()
    }
  })

  it('keeps each note within 2,048 characters and lists every task exactly once', async () => {
    const h = setup('many')
    try {
      for (let i = 0; i < 12; i++) await h.background(`${String(i).padStart(2, '0')} ${'c'.repeat(200)}`)
      const listed: string[] = []
      const notes: string[] = []
      for (;;) {
        const result = await h.stopping()
        if (result?.action !== 'continue') break
        notes.push(result.note)
        expect(result.note.length).toBeLessThanOrEqual(2_048)
        // The first lines that fit, between the opening and the closing sentence.
        expect(result.note.startsWith(`${HARNESS_TURN_TASKS}\nStill running:\n- t`)).toBe(true)
        expect(result.note.endsWith(`\n${CLOSING}`)).toBe(true)
        listed.push(...[...result.note.matchAll(/^- (t\d+) \(command: \d\d c{117}\), /gm)].map((m) => m[1]!))
      }
      expect(listed).toEqual(Array.from({ length: 12 }, (_, i) => `t${i + 1}`))
      // One more line would not have fitted in the first note.
      expect(notes.length).toBeGreaterThan(1)
      expect(notes[0]!.length + notes[0]!.split('\n')[2]!.length + 1).toBeGreaterThan(2_048)
    } finally {
      await h.tasks.dispose()
    }
  })

  // The list says a background task keeps running after the final message; closing the session keeps
  // that promise for the tasks it named that way, through the registry's kept jobs, and stops the rest.
  it('lets the background tasks it listed outlive the session and stops the others', async () => {
    const h = setup('kept')
    try {
      await h.background('python3 -m http.server 8080')
      await h.timedOut('make world', 1)
      expect(await h.stopping()).toEqual(
        listing(
          `- t1 (command: python3 -m http.server 8080), running for 1 s: ${BACKGROUND}`,
          `- t2 (command: make world), running for 1 s: ${AWAITED}`,
        ),
      )
      // Started after the list: the model was never told it would be left running.
      await h.background('sleep 300')
      await h.hooks.shutdown({ reason: 'close' } as never, h.at())
      expect(h.jobs.list(h.tool)).toEqual([])
      // The run was to wait for the command the model was waiting on; it is not left behind.
      expect(h.procs.map((proc) => ({ released: proc.released, closed: proc.closed }))).toEqual([
        { released: true, closed: false },
        { released: false, closed: true },
        { released: false, closed: true },
      ])
      // The session's bookkeeping is gone with it.
      expect(await h.stopping()).toEqual({ action: 'stop' })
    } finally {
      await h.tasks.dispose()
    }
  })
})

describe('jobs registration under the minimal-harness switch', () => {
  async function registered(preset: Record<string, unknown>) {
    const tools: ToolDef[] = []
    const hooks: string[] = []
    const api = {
      registerHook: (name: string) => {
        hooks.push(name)
        return () => {}
      },
      registerTool: (tool: ToolDef) => {
        if (tools.some((t) => t.name === tool.name)) throw new Error(`E_REGISTRY_DUPLICATE: ${tool.name}`)
        tools.push(tool)
        return () => {}
      },
    } as unknown as ExtensionAPI
    const dispose = await extensionFactoryOf(createJobsExtension(new ShellJobs(), preset))(api)
    if (typeof dispose === 'function') await dispose()
    return { tools: tools.map((tool) => tool.name), hooks, defs: tools }
  }
  const PTY = ['pty_open', 'pty_read', 'pty_send', 'pty_signal', 'pty_resize', 'pty_list', 'pty_close']

  it('registers stop in place of job_list, job_output and job_kill', async () => {
    const on = await registered({ tools: { eval_tweaks: ['minimal-harness'] } })
    expect(on.tools).toEqual(['stop', ...PTY])
    expect(on.hooks).toEqual(['context', 'turn_stopping', 'shutdown'])
    expect(on.defs[0]?.description).toBe(createStopTool(new ShellJobs()).description)
  })

  it('registers the standard job tools, unchanged, without it', async () => {
    for (const preset of [{}, { tools: { eval_tweaks: ['compact-job-list'] } }]) {
      const off = await registered(preset)
      expect(off.tools).toEqual(['job_list', 'job_output', 'job_kill', ...PTY])
      expect(off.hooks).toEqual(['context', 'turn_stopping', 'shutdown'])
    }
  })
})
