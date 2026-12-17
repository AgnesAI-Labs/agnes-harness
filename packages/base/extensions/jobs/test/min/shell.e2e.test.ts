import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testFsPolicy } from '@agnes/core/testkit'
import type { HookContext } from '@agnes/extension-api'
import { openLocalProcess } from '@agnes/host-infrastructure/adapters/process'
import { createSandboxSeam } from '@agnes/host-infrastructure/sandbox-seam'
import {
  HARNESS_TURN_RESUME,
  HARNESS_TURN_TASKS,
  HARNESS_TURN_WAIT,
  readHarnessSectionText,
} from '@agnes/protocol/minimal-harness'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../../testkit/tool-context.js'
import { createShellTool } from '../../../tools-core/src/min/shell.js'
import { createStopTool, minJobHooks } from '../../src/min/index.js'
import { minTasksFor } from '../../src/min/tasks.js'
import { ShellJobs } from '../../src/registry.js'
import { textOf } from './processes.js'

// The minimal-harness shell, background tasks and stop over real processes, started the way the
// Host starts them.

const logs = mkdtempSync(join(tmpdir(), 'agh-min-e2e-'))
afterAll(() => rmSync(logs, { recursive: true, force: true }))

const STOPPING = { turn: 1, step: 2, proposedReason: 'completed' as const }

/** One shell tool over real processes; every call is its own tool use. */
function shell(sessionKey: string, timeoutMs = 10_000) {
  const jobs = new ShellJobs()
  const tasks = minTasksFor(jobs)
  tasks.logRoot = logs
  const ctx = fakeToolContext({ cwd: realpathSync(tmpdir()), sessionKey, timeoutMs })
  ctx.sandbox.openProcess = (request) => openLocalProcess({ ...request, cwd: request.cwd ?? ctx.cwd })
  const tool = createShellTool(jobs)
  const hooks = minJobHooks(jobs)
  const hook = {
    session: ctx.session,
    signal: new AbortController().signal,
    platform: { shell: 'posix' },
    unattended: true,
  } as unknown as HookContext
  let call = 0
  const run = (args: Record<string, unknown>) => {
    Object.assign(ctx.session, { toolUseId: `call-${++call}` })
    return tool.execute(args as never, ctx)
  }
  return {
    jobs,
    tasks,
    ctx,
    run,
    hooks,
    hook,
    stop: (id: string) => createStopTool(jobs).execute({ id }, ctx),
    sections: async () => (await hooks.context({} as never, hook))?.sections ?? [],
    stopping: () => hooks.turn_stopping(STOPPING, hook),
  }
}

describe.skipIf(process.platform === 'win32')('minimal-harness shell commands as real processes', () => {
  it('runs bash syntax, each call a new process in the workspace with nothing carried over', async () => {
    const { tasks, ctx, run } = shell('bash')
    try {
      for (const command of [
        '[[ 1 == 1 ]] && echo ok',
        'time true',
        'x=a:b; echo ${x//:/ }',
        'false | true; echo ${PIPESTATUS[0]}',
      ])
        expect(await run({ command })).toMatchObject({ exitCode: 0 })
      expect(textOf(await run({ command: '[[ 1 == 1 ]] && echo ok' }))).toMatch(
        /^ok\n\[exit 0 in \d+\.\ds\]$/,
      )
      expect(textOf(await run({ command: 'x=a:b; echo ${x//:/ }; [[ -n x ]] && echo ok' }))).toMatch(
        /^a b\nok\n\[exit 0 in \d+\.\ds\]$/,
      )
      // A cd, a variable and a function of one call are gone in the next.
      await run({ command: 'cd / && export CARRIED=yes && carried() { :; }' })
      expect(
        textOf(
          await run({ command: 'pwd; echo "${CARRIED-unset}"; type carried >/dev/null 2>&1 || echo gone' }),
        ),
      ).toMatch(new RegExp(`^${ctx.cwd}\nunset\ngone\n`))
    } finally {
      await tasks.dispose()
    }
  })

  it('returns both streams as one in the order written, and an exit status without comment', async () => {
    const { tasks, run } = shell('merged')
    try {
      const failed = await run({ command: 'echo one; echo two >&2; echo three; ls /nonexistent-agh; exit 3' })
      expect(textOf(failed)).toMatch(
        /^one\ntwo\nthree\nls: [^\n]*nonexistent-agh[^\n]*\n\[exit 3 in \d+\.\ds\]$/,
      )
      // A non-zero exit is the command's own result, not a failed call, and carries no advice.
      expect(failed.isError).toBeUndefined()
      expect(textOf(failed)).not.toMatch(/retry|try again|rerun|run it again/i)
      expect(failed).toMatchObject({ providerExecuted: true, exitCode: 3, signal: null, timedOut: false })
      expect(failed.details).toMatchObject({ status: 'failed', exitCode: 3 })
      // The shell's own complaint is in the same stream, where the command stood.
      expect(textOf(await run({ command: 'echo before; nosuchcommand-agh; echo after' }))).toMatch(
        /^before\n[^\n]*nosuchcommand-agh[^\n]*\nafter\n\[exit 0 in /,
      )
      const quiet = textOf(await run({ command: 'true' }))
      expect(quiet.split('\n').at(-1)).toMatch(/^\[exit 0 in \d+\.\ds\]$/)
      expect(quiet).toMatch(/^\[exit 0 in \d+\.\ds\]$/)
    } finally {
      await tasks.dispose()
    }
  })

  it('has no input and no terminal, pages nothing, and finds the bundled rg after the PATH', async () => {
    const { tasks, run } = shell('environment')
    try {
      expect(
        textOf(await run({ command: 'cat; read answer; echo "[$answer]"; test -t 1 || echo no-tty' })),
      ).toMatch(/^\[\]\nno-tty\n/)
      expect(
        textOf(
          await run({
            command: 'echo "$PAGER $GIT_PAGER $GH_PAGER $GIT_EDITOR $GIT_TERMINAL_PROMPT $NO_COLOR $TERM"',
          }),
        ),
      ).toMatch(/^cat cat cat true 0 1 dumb\n/)
      expect(textOf(await run({ command: 'echo "${PATH##*:}"; PATH="${PATH##*:}" rg --version' }))).toMatch(
        /bin\nripgrep \d/,
      )
    } finally {
      await tasks.dispose()
    }
  })

  it('cuts long output to whole lines from both ends and saves all of it to a file', async () => {
    const { tasks, ctx, run } = shell('long')
    try {
      const result = textOf(await run({ command: 'seq 1 20000; echo last line >&2' }))
      const note = /\n\[([\d,]+) bytes omitted; full output: (.+\/tasks\/c0001\.log)\]\n/.exec(result)
      if (!note) throw new Error(`missing omission line in ${result.slice(0, 200)}`)
      const [head, tail] = [result.slice(0, note.index + 1), result.slice(note.index + note[0].length)]
      expect(head.startsWith('1\n2\n3\n')).toBe(true)
      expect(head.endsWith('\n')).toBe(true)
      expect(tail).toMatch(/^\d+\n(?:\d+\n)*20000\nlast line\n\[exit 0 in \d+\.\ds\]$/)
      expect(Buffer.byteLength(result)).toBeLessThanOrEqual(ctx.outputMaxBytes)
      const saved = readFileSync(note[2] as string, 'utf8')
      expect(saved.split('\n')).toHaveLength(20002)
      expect(saved.endsWith('20000\nlast line\n')).toBe(true)
      // What is shown and what is left out add up to the file.
      const shown = Buffer.byteLength(head) + Buffer.byteLength(tail.slice(0, tail.lastIndexOf('[exit')))
      expect(shown + Number((note[1] as string).replaceAll(',', ''))).toBe(Buffer.byteLength(saved))
      // Many short lines are held to the line limit too.
      const lines = textOf(await run({ command: 'yes | head -n 5000' }))
      expect(lines.split('\n').length).toBeLessThan(2010)
      expect(lines).toMatch(/\n\[[\d,]+ bytes omitted; full output: .+c0002\.log\]\n/)
    } finally {
      await tasks.dispose()
    }
  })

  it('moves a command still running at the timeout to the background and hands its report to the context hook', async () => {
    const { tasks, run, sections, stopping } = shell('timeout')
    try {
      const slow = await run({ command: 'sleep 3; echo done', timeout: 1 })
      const text = textOf(slow)
      const log = /Log: (.+\/tasks\/t1\.log)\./.exec(text)?.[1] as string
      expect(text).toBe(
        `[still running after 1s; now background task t1. Its result will be delivered when it ends; do not wait or poll. Log: ${log}. To end it early: stop t1]`,
      )
      expect(slow.isError).toBeUndefined()
      expect(slow.details).toMatchObject({ taskId: 't1', status: 'running', exitCode: null })
      // While it runs there is nothing to report. A model that ends its message is shown the task
      // once, and the next end of message is held until the command is done.
      expect((await sections()).map((section) => section.id)).toEqual(['harness-context:shell'])
      expect(await stopping()).toEqual({
        action: 'continue',
        note: expect.stringMatching(
          /^\[\[minimal-harness:tasks\]\]\nStill running:\n- t1 \(command: sleep 3; echo done\), running for \d+ s: you were waiting for it\. When you end your message the run waits for it and you get its result\.\nThis run ends with your final message\. Use stop on a task that should not outlive it or that will never end, then give your final message\.$/,
        ),
      })
      expect(await stopping()).toEqual({ action: 'continue', note: HARNESS_TURN_WAIT })
      // When it has ended, its report is not in the conversation yet: back to the model.
      await vi.waitFor(
        async () => expect(await stopping()).toEqual({ action: 'continue', note: HARNESS_TURN_RESUME }),
        { timeout: 8_000, interval: 100 },
      )
      const report = (await sections()).find((section) => section.id === 'harness-task:t1')
      expect(report).toMatchObject({ order: 0, delivery: 'live-note' })
      const read = readHarnessSectionText(report?.content ?? '')
      expect(read?.header).toEqual({
        id: 't1',
        status: 'exited',
        exit: 0,
        seconds: expect.any(Number),
        started: expect.any(Number),
      })
      expect(read?.body).toBe(`command: sleep 3; echo done\ndone\n[full output: ${log}]`)
      // The log is a plain file with everything the command printed.
      expect(readFileSync(log, 'utf8')).toBe('done\n')
      // The report is returned on every later request too, and nothing is left to wait for.
      expect((await sections()).map((section) => section.id)).toEqual([
        'harness-context:shell',
        'harness-task:t1',
      ])
      expect(await stopping()).toEqual({ action: 'stop' })
    } finally {
      await tasks.dispose()
    }
  }, 20_000)

  it('resumes the turn once for a report the context hook has not handed over', async () => {
    const { tasks, run, sections, stopping } = shell('resume')
    try {
      await run({ command: 'sleep 1.3; echo late; exit 4', timeout: 1 })
      // The list, then the wait, then the report that is not yet in the conversation.
      expect(await stopping()).toMatchObject({
        action: 'continue',
        note: expect.stringContaining(`${HARNESS_TURN_TASKS}\nStill running:\n- t1 `),
      })
      await vi.waitFor(
        async () => expect(await stopping()).toEqual({ action: 'continue', note: HARNESS_TURN_RESUME }),
        { timeout: 8_000, interval: 100 },
      )
      expect(await stopping()).toEqual({ action: 'stop' })
      const report = readHarnessSectionText((await sections())[1]?.content ?? '')
      expect(report?.header).toMatchObject({ id: 't1', status: 'exited', exit: 4 })
      expect(report?.body).toMatch(/^command: sleep 1\.3; echo late; exit 4\nlate\n\[full output: /)
    } finally {
      await tasks.dispose()
    }
  }, 20_000)

  it('starts background tasks at once, numbers them in order, and stop returns what one printed', async () => {
    const { tasks, ctx, run, stop, sections } = shell('background')
    try {
      const quick = await run({ command: 'echo hello; exit 0', background: true })
      const first = tasks.findTask(ctx, 't1')?.logPath
      expect(textOf(quick)).toBe(
        `[background task t1 started. Its result will be delivered when it ends; do not wait or poll. Log: ${first}. To end it early: stop t1]`,
      )
      // A server: stop ends its whole process group and returns what it printed.
      const server = await run({
        command: 'echo $$; (trap "" HUP; sleep 300) & echo child:$!; wait',
        background: true,
      })
      const second = tasks.findTask(ctx, 't2')?.logPath
      expect(textOf(server)).toBe(
        `[background task t2 started. Its result will be delivered when it ends; do not wait or poll. Log: ${second}. To end it early: stop t2]`,
      )
      expect(server.details).toMatchObject({ taskId: 't2', status: 'running' })
      const task = () => tasks.findTask(ctx, 't2')
      await vi.waitFor(() => expect(task()?.stdout).toMatch(/child:\d+/))
      const child = Number(/child:(\d+)/.exec(task()?.stdout ?? '')?.[1])
      expect(() => process.kill(child, 0)).not.toThrow()
      const stopped = await stop('t2')
      expect(stopped.isError).toBeUndefined()
      expect(textOf(stopped)).toMatch(
        /^stopped t2 \(command: echo \$\$; [^\n]*\) after \d+s\n\d+\nchild:\d+\n[\s\S]*\[full output: .+t2\.log\]$/,
      )
      await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow())
      // Stopping a task that has ended, by a stop or by itself, is not an error.
      const again = await stop('t2')
      expect(again.isError).toBeUndefined()
      expect(textOf(again)).toBe('t2 had already been stopped')
      await vi.waitFor(() => expect(tasks.findTask(ctx, 't1')?.status).toBe('completed'))
      const ended = await stop('t1')
      expect(ended.isError).toBeUndefined()
      expect(textOf(ended)).toBe('t1 had already exited with status 0')
      // The task that ended by itself is reported; the stopped one's result was the stop.
      expect((await sections()).map((section) => section.id)).toEqual([
        'harness-context:shell',
        'harness-task:t1',
      ])
      const unknown = await stop('t7')
      expect(unknown.isError).toBe(true)
      expect(textOf(unknown)).toBe('No task has the id "t7". No task is running.')
    } finally {
      await tasks.dispose()
    }
  }, 20_000)

  // What a command leaves running with & is a background task: the call returns when the command
  // itself is done.
  it('returns when the command ends and keeps what it left running with & as a background task', async () => {
    const { tasks, ctx, run, stop } = shell('left-running')
    try {
      const started = Date.now()
      const result = await run({ command: 'nohup sleep 30 >/dev/null 2>&1 & echo started; exit 3' })
      expect(Date.now() - started).toBeLessThan(900)
      expect(textOf(result)).toMatch(
        /^started\n\[exit 3 in \d+\.\ds\]\n\[processes left running are background task t1\. Log: .+t1\.log\. To end it: stop t1\]$/,
      )
      expect(tasks.findTask(ctx, 't1')).toMatchObject({ status: 'running', code: null })
      expect(textOf(await stop('t1'))).toMatch(/^stopped t1 /)
    } finally {
      await tasks.dispose()
    }
  })

  it('names the signal that ended a command', async () => {
    const { tasks, run } = shell('self-kill')
    try {
      const r = await run({ command: 'echo before; kill -TERM $$; echo after' })
      expect(textOf(r)).toMatch(/^before\n\[exit 143, ended by SIGTERM in \d+\.\ds\]$/)
      expect(r).toMatchObject({ exitCode: 143, signal: 'SIGTERM', timedOut: false, providerExecuted: true })
      expect(r.structured).toMatchObject({ exitCode: 143, signal: 'SIGTERM', terminatedBySignal: true })
    } finally {
      await tasks.dispose()
    }
  })

  it('runs the command with sh where bash cannot be started, and says so in the session context', async () => {
    const { tasks, ctx, run, sections } = shell('missing-interpreter')
    const open = ctx.sandbox.openProcess!
    ctx.sandbox.openProcess = (request) =>
      open(request.argv[0] === 'bash' ? { ...request, argv: ['/nonexistent/agh-test-bash'] } : request)
    try {
      expect((await sections())[0]?.content).toBe('bash')
      const result = await run({ command: 'printf "%s" "$WORKSPACE"' })
      expect(result).toMatchObject({ providerExecuted: true, exitCode: 0, structured: { stdout: ctx.cwd } })
      expect((await sections())[0]?.content).toBe(
        'sh (no bash here: no [[ ]], arrays, ${var//a/b} or `time`)',
      )
    } finally {
      await tasks.dispose()
    }
  })

  // The Host's own launch path: the sandbox seam admits the interpreter and the whole script as one
  // sealed request, and passes the command environment on.
  it('starts a command through the sandbox seam with its entire script sealed by the Host', async () => {
    const { tasks, ctx, run } = shell('sealed')
    const policy = testFsPolicy(ctx.cwd)
    const launches: { argv: readonly string[]; env: Readonly<Record<string, string>> | undefined }[] = []
    const seam = await createSandboxSeam().forWorkspace({
      root: ctx.cwd,
      policy,
      shell: 'posix',
      execBackend: 'l1',
      enforcement: { level: 'full', scope: ['file', 'network', 'process'] },
      binding: () => ({ policyDigest: policy.digest }),
      readiness: { ready: async () => ({ confine: async ({ argv }) => argv }) },
      exec: async () => {
        throw new Error('expected session-owned process')
      },
      openProcess: async (argv, options) => {
        launches.push({ argv, env: options.env })
        expect(options.stdin).toContain("eval 'echo sealed; echo error >&2; exit 2' </dev/null")
        const handle = await openLocalProcess({
          argv,
          cwd: options.cwd,
          stdin: options.stdin!,
          ...(options.env ? { env: options.env } : {}),
        })
        await expect(handle.write('unused')).rejects.toThrow('sealed')
        return handle
      },
    })
    ctx.sandbox.openProcess = seam.openProcess!
    try {
      const result = await run({ command: 'echo sealed; echo error >&2; exit 2' })
      expect(textOf(result)).toMatch(/^sealed\nerror\n\[exit 2 in \d+\.\ds\]$/)
      expect(launches).toEqual([
        {
          argv: ['bash', '--noprofile', '--norc', '-s'],
          env: expect.objectContaining({
            PAGER: 'cat',
            GIT_TERMINAL_PROMPT: '0',
            TERM: 'dumb',
            WORKSPACE: ctx.cwd,
          }),
        },
      ])
    } finally {
      await tasks.dispose()
    }
  })

  it('takes the aliases and a millisecond timeout on a real command', async () => {
    const { tasks, run } = shell('aliases')
    try {
      expect(textOf(await run({ cmd: 'echo aliased' }))).toMatch(/^aliased\n\[exit 0 in \d+\.\ds\]$/)
      const started = Date.now()
      const moved = textOf(await run({ cmd: 'sleep 5', timeout_ms: 1000 }))
      expect(Date.now() - started).toBeLessThan(3_000)
      expect(moved).toMatch(/^\[still running after 1s; now background task t1\. /)
      expect(textOf(await run({ cmd: 'sleep 5', run_in_background: true }))).toMatch(
        /^\[background task t2 started\. /,
      )
    } finally {
      await tasks.dispose()
    }
  }, 20_000)

  // In a run nobody attends, a server the task asked for must outlive the session. The tasks the
  // model was told would keep running are let go at session close through the registry's kept jobs;
  // anything else is still stopped.
  it('lets the background tasks an unattended turn listed outlive session close, and still stops the rest', async () => {
    const { jobs, tasks, ctx, run, hooks, hook, stopping } = shell('kept')
    const dir = mkdtempSync(join(tmpdir(), 'agh-min-kept-'))
    const pid = (name: string) => Number(readFileSync(join(dir, name), 'utf8'))
    const alive = (value: number) => {
      try {
        process.kill(value, 0)
        return true
      } catch {
        return false
      }
    }
    const pids: number[] = []
    try {
      // Left running by a command that itself ended, and one started in the background that keeps
      // writing to its output.
      await run({ command: `nohup sleep 300 >/dev/null 2>&1 & echo $! > ${dir}/a.pid` })
      await run({
        command: `(while :; do echo tick; sleep 0.1; done) & echo $! > ${dir}/b.pid; wait`,
        background: true,
      })
      await vi.waitFor(() => expect(pid('a.pid') && pid('b.pid')).toBeGreaterThan(0))
      pids.push(pid('a.pid'), pid('b.pid'))
      const listed = await stopping()
      expect(listed).toMatchObject({ action: 'continue' })
      expect((listed as { note: string }).note).toMatch(
        /^\[\[minimal-harness:tasks\]\]\nStill running:\n- t1 \(command: nohup sleep 300 [^\n]*\), running for \d+ s: started in the background\. It keeps running after your final message, and its result will not reach you\.\n- t2 \(command: \(while :; do echo tick; [^\n]*\), running for \d+ s: started in the background\. [^\n]*\nThis run ends with your final message\. /,
      )
      // Started after the list: the model was never told it would be left running.
      await run({ command: `sleep 300 & echo $! > ${dir}/c.pid; wait`, background: true })
      await vi.waitFor(() => expect(pid('c.pid')).toBeGreaterThan(0))
      pids.push(pid('c.pid'))
      await hooks.shutdown({ reason: 'close' } as never, hook)
      expect(jobs.list(ctx)).toEqual([])
      await vi.waitFor(() => expect(alive(pid('c.pid'))).toBe(false))
      // Well past the Host letting go of its pipes, the writer has not died of a closed one.
      await new Promise((done) => setTimeout(done, 1500))
      expect([alive(pid('a.pid')), alive(pid('b.pid'))]).toEqual([true, true])
    } finally {
      for (const value of pids)
        try {
          process.kill(value, 'SIGKILL')
        } catch {
          /* already gone */
        }
      await tasks.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20_000)
})
