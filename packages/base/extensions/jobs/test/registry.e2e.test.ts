import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testFsPolicy } from '@agnes/core/testkit'
import type { HookContext } from '@agnes/extension-api'
import { openLocalProcess } from '@agnes/host-infrastructure/adapters/process'
import { createSandboxSeam } from '@agnes/host-infrastructure/sandbox-seam'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { createShellTool } from '../../tools-core/src/tools/shell.js'
import { createStopTool, jobHooks } from '../src/index.js'
import { legacyProcess } from '../src/legacy-process.js'
import { ShellJobs } from '../src/registry.js'

const logs = mkdtempSync(join(tmpdir(), 'agh-jobs-e2e-'))
afterAll(() => rmSync(logs, { recursive: true, force: true }))

const context = (sessionKey = 'jobs', timeoutMs = 10_000) => {
  const ctx = fakeToolContext({ cwd: realpathSync(tmpdir()), sessionKey, timeoutMs })
  ctx.sandbox.confine = async (argv) => argv
  return ctx
}
const textOf = (result: { content: unknown[] }) => (result.content[0] as { text: string }).text
/** One shell tool over real processes; every call is its own tool use. */
function shell(sessionKey: string, timeoutMs?: number) {
  const jobs = new ShellJobs(logs)
  const ctx = context(sessionKey, timeoutMs)
  const tool = createShellTool(jobs)
  let call = 0
  const run = (args: { command: string; timeout?: number; background?: boolean }) => {
    Object.assign(ctx.session, { toolUseId: `call-${++call}` })
    return tool.execute(args, ctx)
  }
  return { jobs, ctx, run, stop: (id: string) => createStopTool(jobs).execute({ id }, ctx) }
}

describe.skipIf(process.platform === 'win32')('shell commands as real processes', () => {
  it('runs bash syntax, each call a new process in the workspace with nothing carried over', async () => {
    const { jobs, ctx, run } = shell('bash')
    try {
      for (const command of [
        'time true',
        'x=a:b; echo ${x//:/ }',
        '[[ -n x ]] && echo ok',
        'false | true; echo ${PIPESTATUS[0]}',
      ])
        expect(await run({ command })).toMatchObject({ exitCode: 0 })
      expect(textOf(await run({ command: 'x=a:b; echo ${x//:/ }; [[ -n x ]] && echo ok' }))).toMatch(
        /^a b\nok\n\[exit 0 in \d+\.\ds\]$/,
      )
      await run({ command: 'cd / && export CARRIED=yes && carried() { :; }' })
      expect(
        textOf(
          await run({ command: 'pwd; echo "${CARRIED-unset}"; type carried >/dev/null 2>&1 || echo gone' }),
        ),
      ).toMatch(new RegExp(`^${ctx.cwd}\nunset\ngone\n`))
    } finally {
      await jobs.dispose()
    }
  })

  it('returns both streams as one in the order written, and an exit status without comment', async () => {
    const { jobs, run } = shell('merged')
    try {
      const failed = await run({ command: 'echo one; echo two >&2; echo three; ls /nonexistent-agh; exit 3' })
      expect(textOf(failed)).toMatch(
        /^one\ntwo\nthree\nls: [^\n]*nonexistent-agh[^\n]*\n\[exit 3 in \d+\.\ds\]$/,
      )
      // A non-zero exit is the command's own result, not a failed call.
      expect(failed.isError).toBeUndefined()
      expect(failed).toMatchObject({ providerExecuted: true, exitCode: 3, signal: null, timedOut: false })
      expect(failed.details).toMatchObject({ status: 'failed', exitCode: 3 })
      // The shell's own complaint is in the same stream, where the command stood.
      expect(textOf(await run({ command: 'echo before; nosuchcommand-agh; echo after' }))).toMatch(
        /^before\n[^\n]*nosuchcommand-agh[^\n]*\nafter\n\[exit 0 in /,
      )
      expect(textOf(await run({ command: 'true' }))).toMatch(/^\[exit 0 in \d+\.\ds\]$/)
    } finally {
      await jobs.dispose()
    }
  })

  it('has no input and no terminal, pages nothing, and finds the bundled rg after the PATH', async () => {
    const { jobs, run } = shell('environment')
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
      await jobs.dispose()
    }
  })

  it('cuts long output to whole lines from both ends and saves all of it to a file', async () => {
    const { jobs, ctx, run } = shell('long')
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
      await jobs.dispose()
    }
  })

  it('moves a command still running at the timeout to the background, delivers its result, and stops another with its children', async () => {
    const { jobs, ctx, run, stop } = shell('timeout')
    const hooks = jobHooks(jobs)
    const delivered = async () =>
      (
        await hooks.context(
          {} as never,
          { session: ctx.session, signal: ctx.signal } as unknown as HookContext,
        )
      ).untrustedContext
    try {
      const slow = await run({ command: 'echo start; sleep 2; echo finished; exit 4', timeout: 1 })
      const text = textOf(slow)
      const log = /Log: (.+\/tasks\/t1\.log)\./.exec(text)?.[1] as string
      expect(text).toBe(
        `start\n[still running after 1s; now background task t1. Its result will be delivered when it ends; do not wait or poll. Log: ${log}. To end it early: stop t1]`,
      )
      expect(slow.isError).toBeUndefined()
      // The log is a plain file that can be read while the task runs.
      expect(readFileSync(log, 'utf8')).toBe('start\n')
      expect(await delivered()).toBeUndefined()
      await vi.waitFor(async () => expect(await delivered()).toBeDefined(), { timeout: 5_000 })
      expect(await delivered()).toMatch(
        new RegExp(
          `^<harness kind="task" id="t1" status="exited" exit="4" seconds="\\d+">\ncommand: echo start; sleep 2; echo finished; exit 4\nstart\nfinished\n\\[full output: ${log}\\]\n</harness>$`,
        ),
      )
      // A server: stop ends its whole process group and returns what it printed.
      const server = await run({
        command: 'echo $$; (trap "" HUP; sleep 300) & echo child:$!; wait',
        background: true,
      })
      expect(textOf(server)).toMatch(/^\[background task t2 started\. /)
      const task = () => jobs.findTask(ctx, 't2')
      await vi.waitFor(() => expect(task()?.stdout).toMatch(/child:\d+/))
      const child = Number(/child:(\d+)/.exec(task()?.stdout ?? '')?.[1])
      expect(() => process.kill(child, 0)).not.toThrow()
      expect(textOf(await stop('t2'))).toMatch(
        /^stopped t2 \(command: echo \$\$; [^\n]*\) after \d+s\n\d+\nchild:\d+\n[\s\S]*\[full output: .+t2\.log\]$/,
      )
      await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow())
      expect(textOf(await stop('t2'))).toBe('t2 had already been stopped')
      // A stopped task's result was the stop; nothing more is delivered for it.
      expect(await delivered()).not.toContain('id="t2"')
      const unknown = await stop('t7')
      expect(unknown.isError).toBe(true)
      expect(textOf(unknown)).toBe('No task has the id "t7". No task is running.')
    } finally {
      await jobs.dispose()
    }
  }, 20_000)

  // `nohup make &` in a command was once reaped the moment its shell ended. What a command leaves
  // running with & is a background task: the call returns when the command itself is done.
  it('returns when the command ends and keeps what it left running with & as a background task', async () => {
    const { jobs, ctx, run, stop } = shell('left-running')
    try {
      const started = Date.now()
      const result = await run({ command: 'nohup sleep 30 >/dev/null 2>&1 & echo started; exit 3' })
      expect(Date.now() - started).toBeLessThan(900)
      expect(textOf(result)).toMatch(
        /^started\n\[exit 3 in \d+\.\ds\]\n\[processes left running are background task t1\. Log: .+t1\.log\. To end it: stop t1\]$/,
      )
      expect(jobs.findTask(ctx, 't1')).toMatchObject({ status: 'running', code: null })
      expect(textOf(await stop('t1'))).toMatch(/^stopped t1 /)
    } finally {
      await jobs.dispose()
    }
  })

  it('starts a background one-shot with its entire script sealed by the Host', async () => {
    const jobs = new ShellJobs(logs)
    const ctx = context('sealed')
    const policy = { ...testFsPolicy(ctx.cwd), loopbackServe: true }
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
        expect(argv).toEqual(['bash', '--noprofile', '--norc', '-s'])
        expect(options.stdin).toContain('printf sealed')
        expect(options.sandbox.policy?.network.mode).toBe('loopback-serve')
        const handle = await openLocalProcess({ argv, cwd: options.cwd, stdin: options.stdin! })
        await expect(handle.write('unused')).rejects.toThrow('sealed')
        return handle
      },
    })
    ctx.sandbox.openProcess = seam.openProcess!
    try {
      const result = await createShellTool(jobs).execute({ command: 'printf sealed', background: true }, ctx)
      expect(result.isError).toBeUndefined()
      expect(textOf(result)).toMatch(/^\[background task t1 started\. /)
      const id = jobs.list(ctx)[0]!.id
      expect(await jobs.wait(ctx, id, 2000)).toMatchObject({ stdout: 'sealed', code: 0 })
    } finally {
      await jobs.dispose()
    }
  })
  it.each(['SIGKILL', 'SIGTERM'] as const)(
    'does not revisit a process group missing at %s when its pending exit event arrives',
    async (name) => {
      const handle = await legacyProcess(context(), ['sh', '-c', 'exit 0'], tmpdir())
      const gone = Object.assign(new Error('group already gone'), { code: 'ESRCH' })
      const signal = vi
        .spyOn(process, 'kill')
        .mockImplementationOnce(() => {
          throw gone
        })
        .mockImplementation(() => {
          throw Object.assign(new Error('would signal a reused group'), { code: 'EPERM' })
        })
      try {
        if (name === 'SIGKILL') await expect(handle.close()).resolves.toBeUndefined()
        else {
          await expect(handle.signal(name)).rejects.toBe(gone)
          await expect(handle.exited).resolves.toEqual({ code: 0 })
        }
        await expect(handle.close()).resolves.toBeUndefined()
        expect(signal).toHaveBeenCalledTimes(1)
        await expect(handle.close()).resolves.toBeUndefined()
        expect(signal).toHaveBeenCalledTimes(1)
      } finally {
        signal.mockRestore()
        await handle.close().catch(() => undefined)
      }
    },
  )
  it('keeps the first process-group permission denial visible and allows a later cleanup retry', async () => {
    const handle = await legacyProcess(context(), ['sh', '-c', 'sleep 30'], tmpdir())
    const denied = Object.assign(new Error('permission denied'), { code: 'EPERM' })
    const signal = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
      throw denied
    })
    try {
      await expect(handle.close()).rejects.toBe(denied)
    } finally {
      signal.mockRestore()
      await handle.close()
    }
  })
  it('swallows post-exit EPERM with no live group members only on macOS, and always retains live EPERM', async () => {
    const eperm = Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
    const signal = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw eperm
    })
    const exitedHandle = await legacyProcess(context(), ['sh', '-c', 'exit 0'], tmpdir())
    const liveHandle = await legacyProcess(context(), ['sh', '-c', 'sleep 30'], tmpdir())
    try {
      if (process.platform === 'darwin') {
        await expect(exitedHandle.exited).resolves.toEqual({ code: 0 })
        await expect(exitedHandle.close()).resolves.toBeUndefined()
      } else {
        await expect(exitedHandle.exited).resolves.toEqual({ code: 0, error: eperm })
        await expect(exitedHandle.close()).rejects.toBe(eperm)
      }
      await expect(liveHandle.close()).rejects.toBe(eperm)
    } finally {
      signal.mockRestore()
      await exitedHandle.close().catch(() => undefined)
      await liveHandle.close().catch(() => undefined)
    }
  })
  it('does not signal a process group again after successfully killing it', async () => {
    const ctx = context()
    const handle = await legacyProcess(ctx, ['sh', '-c', 'sleep 30'], tmpdir())
    const original = process.kill.bind(process)
    const killed = new Set<number>()
    const signal = vi.spyOn(process, 'kill').mockImplementation((pid, name) => {
      if (pid < 0 && name === 'SIGKILL') {
        if (killed.has(pid)) throw Object.assign(new Error('group already killed'), { code: 'EPERM' })
        killed.add(pid)
      }
      return original(pid, name)
    })
    try {
      await expect(handle.close()).resolves.toBeUndefined()
      expect(signal).toHaveBeenCalledTimes(1)
      await expect(handle.close()).resolves.toBeUndefined()
      expect(signal).toHaveBeenCalledTimes(1)
    } finally {
      signal.mockRestore()
      await handle.close().catch(() => undefined)
    }
  })
  it('adopts a repeated call and stops running commands when the session ends', async () => {
    const jobs = new ShellJobs(logs)
    const ctx = context('close')
    try {
      const tool = createShellTool(jobs)
      const started = await tool.execute({ command: 'sleep 30', background: true }, ctx)
      expect(started.details).toMatchObject({ jobId: jobs.list(ctx)[0]!.id, taskId: 't1', status: 'running' })
      await tool.execute({ command: 'sleep 30', background: true }, ctx)
      expect(jobs.list(ctx)).toHaveLength(1)
      await jobs.closeSession(ctx.session.key)
      expect(jobs.list(ctx)).toEqual([])
    } finally {
      await jobs.dispose()
    }
  })
  // A daemon such as nginx forks, moves to its own session and keeps the command's output. The
  // command's shell ended, yet its output never reached end of file: the call said the job kept
  // running and stopping it waited out the tool's time limit.
  it('ends a command whose detached daemon keeps its output, and stops a running one quickly', async () => {
    const { jobs, ctx, run, stop } = shell('daemon')
    const daemon = `perl -e 'use POSIX; $| = 1; pipe(my $r, my $w); if (my $pid = fork) { close $w; <$r>; print "daemon:$pid\\n"; exit 0 } close $r; POSIX::setsid(); print $w "1\\n"; close $w; sleep 30'`
    const pids: number[] = []
    try {
      let started = Date.now()
      const ended = textOf(await run({ command: daemon }))
      pids.push(Number(/daemon:(\d+)/.exec(ended)?.[1]))
      expect(Date.now() - started).toBeLessThan(2_500)
      expect(ended).toMatch(/\[exit 0 in \d+\.\ds\]$/)
      expect(ended).toContain('still held its output')
      expect(ended).not.toContain('background task')
      expect(ended).not.toContain('AGH_FG')
      expect(jobs.list(ctx)[0]).toMatchObject({ status: 'completed', code: 0, detachedOutput: true })

      // Stopping a command that is still running ends promptly too, though the daemon keeps the pipe.
      await run({ command: `${daemon}; sleep 30`, background: true })
      await vi.waitFor(() => expect(jobs.findTask(ctx, 't1')?.stdout).toMatch(/daemon:\d+/))
      pids.push(Number(/daemon:(\d+)/.exec(jobs.findTask(ctx, 't1')?.stdout ?? '')?.[1]))
      started = Date.now()
      expect(textOf(await stop('t1'))).toMatch(/^stopped t1 /)
      expect(Date.now() - started).toBeLessThan(2_500)
    } finally {
      for (const pid of pids)
        try {
          if (pid) process.kill(pid, 'SIGKILL')
        } catch {
          /* Already gone. */
        }
      await jobs.dispose()
    }
  }, 15_000)
  // Letting go of the output once closed its read end: a daemon that logged afterwards died of
  // SIGPIPE (EPIPE in Node, BrokenPipeError in Python) a second after the command ended.
  it('leaves a detached daemon that keeps logging alive after its command settles', async () => {
    const { jobs, ctx, run } = shell('logging-daemon')
    const daemon = `perl -e 'use POSIX; $| = 1; if (my $pid = fork) { print "daemon:$pid\\n"; exit 0 } POSIX::setsid(); for (1..150) { print STDERR "tick\\n"; select(undef, undef, undef, 0.2) }'`
    let pid = 0
    try {
      const ended = textOf(await run({ command: daemon }))
      pid = Number(/daemon:(\d+)/.exec(ended)?.[1])
      expect(pid).toBeGreaterThan(0)
      expect(ended).toContain('its later output is not captured')
      expect(jobs.list(ctx)[0]).toMatchObject({ status: 'completed', detachedOutput: true })
      await new Promise((r) => setTimeout(r, 2_000))
      expect(() => process.kill(pid, 0)).not.toThrow()
    } finally {
      try {
        if (pid) process.kill(pid, 'SIGKILL')
      } catch {
        /* Already gone. */
      }
      await jobs.dispose()
    }
  }, 15_000)
  // A third-party provider need not let go of output a detached process holds: once the shell said
  // it was exiting, the foreground call waited for the job's end until its own time limit.
  it('waits only briefly for a shell that said it is exiting when the provider never settles', async () => {
    const { jobs, ctx, run } = shell('stuck-provider')
    ctx.sandbox.openProcess = async ({ argv, cwd, env }) => ({
      ...(await legacyProcess(ctx, [...argv], cwd ?? ctx.cwd, { ...env })),
      exited: new Promise(() => undefined),
    })
    try {
      const started = Date.now()
      const text = textOf(await run({ command: 'echo done' }))
      expect(Date.now() - started).toBeLessThan(3_000)
      expect(text).toContain('done')
    } finally {
      await jobs.dispose()
    }
  }, 15_000)
  it('names the signal that ended a command', async () => {
    const { jobs, run } = shell('self-kill')
    try {
      const r = await run({ command: 'echo before; kill -TERM $$; echo after' })
      expect(textOf(r)).toMatch(/^before\n\[exit 143, ended by SIGTERM in \d+\.\ds\]$/)
      expect(r).toMatchObject({ exitCode: 143, signal: 'SIGTERM', timedOut: false, providerExecuted: true })
      expect(r.structured).toMatchObject({ exitCode: 143, signal: 'SIGTERM', terminatedBySignal: true })
    } finally {
      await jobs.dispose()
    }
  })
  it('refuses before spawning if confinement is unavailable', async () => {
    const { jobs, ctx, run } = shell('deny')
    ctx.sandbox.confine = async () => {
      throw new Error('sandbox denied')
    }
    const result = await run({ command: 'echo unsafe', background: true })
    expect(result.isError).toBe(true)
    expect(jobs.list(ctx)).toEqual([])
  })
  it('runs the command with sh where bash cannot be started', async () => {
    const { jobs, ctx, run } = shell('missing-interpreter')
    ctx.sandbox.confine = async (argv) => (argv[0] === 'bash' ? ['/nonexistent/agh-test-bash'] : argv)
    try {
      const result = await run({ command: 'printf "%s" "$WORKSPACE"' })
      expect(result).toMatchObject({ providerExecuted: true, exitCode: 0, structured: { stdout: ctx.cwd } })
      expect(jobs.list(ctx)).toHaveLength(1)
    } finally {
      await jobs.dispose()
    }
  })
  it('reports the status of a command that redirected or closed its own output', async () => {
    const { jobs, ctx, run } = shell('redirect')
    const dir = mkdtempSync(join(tmpdir(), 'agh-bash-redir-'))
    try {
      expect(await run({ command: `exec > ${dir}/build.log; printf done` })).toMatchObject({ exitCode: 0 })
      expect(await run({ command: 'exec 1>&- 2>&-; exit 5' })).toMatchObject({ exitCode: 5 })
      expect(readFileSync(join(dir, 'build.log'), 'utf8')).toBe('done')
      expect(jobs.list(ctx)).toHaveLength(2)
    } finally {
      await jobs.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
