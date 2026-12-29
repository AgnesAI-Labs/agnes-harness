import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testFsPolicy } from '@agnes/core/testkit'
import { openLocalProcess } from '@agnes/host-infrastructure/adapters/process'
import { createSandboxSeam } from '@agnes/host-infrastructure/sandbox-seam'
import { validateMethod } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { bwrapConfine } from '../../sandbox/src/backends.js'
import { createShellTool } from '../../tools-core/src/tools/shell.js'
import { createJobTools, jobHooks } from '../src/index.js'
import { legacyProcess } from '../src/legacy-process.js'
import { createPtyTools } from '../src/pty-tools.js'
import { ShellJobs } from '../src/registry.js'
import { createJobsServices } from '../src/services.js'

const context = (sessionKey = 'jobs') => {
  const ctx = fakeToolContext({ cwd: tmpdir(), sessionKey, timeoutMs: 1000 })
  ctx.sandbox.confine = async (argv) => argv
  return ctx
}
describe.skipIf(process.platform === 'win32')('session shell jobs', () => {
  it('starts a background one-shot with its entire script sealed by the Host', async () => {
    const jobs = new ShellJobs()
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
      // Process substitution: bash runs it, sh does not, whether that is dash or bash in POSIX mode.
      const command = 'cat <(printf sealed)'
      const result = await createShellTool(jobs).execute({ command, background: true }, ctx)
      expect(result.isError).toBeUndefined()
      const id = jobs.list(ctx)[0]!.id
      expect(await jobs.wait(ctx, id, 2000)).toMatchObject({ stdout: 'sealed', code: 0 })
    } finally {
      await jobs.dispose()
    }
  })
  // bubblewrap ends its command when the process that started it ends, so nothing may promise more.
  it('does not offer to let go of a process its sandbox ties to the Host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-bwrap-'))
    // Stands in for the real one, which only Linux has: runs what follows `--`.
    writeFileSync(join(dir, 'bwrap'), '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n', {
      mode: 0o755,
    })
    const open = (argv: string[]) =>
      openLocalProcess({ argv, cwd: dir, env: { PATH: `${dir}:/usr/bin:/bin` } })
    const tied = await open(
      bwrapConfine(['/bin/sh', '-c', 'sleep 30'], {
        cwd: dir,
        allowPaths: [dir],
        denyPaths: [],
        networkAllow: [],
      }),
    )
    const free = await open(['/bin/sh', '-c', 'sleep 30'])
    try {
      expect(tied.release).toBeUndefined()
      expect(free.release).toBeTypeOf('function')
    } finally {
      await Promise.all([tied.close(), free.close()])
      rmSync(dir, { recursive: true, force: true })
    }
  })
  // The list gives a persistent shell's id; that id is the sessionId a later shell call names to keep
  // using the shell, so the model can pick the shell up from the list.
  it('lists a persistent shell under the id a later shell call names, and counts its commands', async () => {
    const jobs = new ShellJobs()
    const ctx = context('list-continue')
    // bash reports the physical directory; a session's cwd is one too.
    Object.assign(ctx, { cwd: realpathSync(ctx.cwd) })
    const shell = createShellTool(jobs)
    const [list] = createJobTools(jobs)
    const listed = async () => ((await list!.execute({}, ctx)).content[0] as { text: string }).text
    const run = (toolUseId: string, args: Record<string, unknown>) => {
      Object.assign(ctx.session, { toolUseId })
      return shell.execute(args as never, ctx)
    }
    try {
      await run('first', { command: 'export AGH_LISTED=yes' })
      const [line, counted, ...rest] = (await listed()).split('\n')
      expect(line).toMatch(/^\S+ shell-session running 0m\d\ds bash$/)
      expect(counted).toBe('1 other finished job not listed; job_output still reads it by id.')
      expect(rest).toEqual([])
      const sessionId = line!.split(' ')[0]!
      const next = await run('second', { command: 'printf "%s" "$AGH_LISTED"', sessionId })
      expect(JSON.stringify(next)).toContain('yes')
      expect((next.details as { sessionId: string }).sessionId).toBe(sessionId)
      // The command is over, but what it started runs on as its job, and is listed when it ends too.
      const left = await run('third', { command: 'sleep 1 & echo ok', sessionId })
      const { jobId } = left.details as { jobId: string }
      expect(await listed()).toMatch(
        new RegExp(
          `^${jobId} running 0m\\d\\ds \\(command ended exit=0, its background processes still run\\) sleep 1 & echo ok$`,
          'm',
        ),
      )
      expect(await jobs.wait(ctx, jobId, 5000)).toMatchObject({ status: 'completed' })
      expect(await listed()).toMatch(new RegExp(`^${jobId} completed exit=0 sleep 1 & echo ok$`, 'm'))
      // A timeout ends the shell with its command; neither takes a background job's place in the list.
      const timedOut = await run('fourth', { command: 'sleep 9', timeoutMs: 50 })
      expect(timedOut.details).toMatchObject({ code: 'SHELL_TIMEOUT' })
      expect(await listed()).toBe(
        `${jobId} completed exit=0 sleep 1 & echo ok\n4 other finished jobs not listed; job_output still reads them by id.`,
      )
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
  it.each([undefined, 0, 2])(
    'keeps a real job beyond the timeout and projects cleanup receipt %s',
    async (stoppedProcesses) => {
      const jobs = new ShellJobs()
      const ctx = context()
      // Let the foreground wait expire while the process is blocked on a pipe. The registry
      // installs its output listener before the fixture releases the shell command.
      let release!: () => Promise<void>
      ctx.sandbox.openProcess = async ({ argv, cwd }) => {
        const handle = await legacyProcess(ctx, [...argv], cwd ?? ctx.cwd)
        let pending = ''
        release = () => handle.write(pending)
        // Delay script delivery until the foreground window ends.
        return {
          ...handle,
          write: async (script) => {
            pending = script
          },
          exited: handle.exited.then((receipt) => ({
            ...receipt,
            ...(stoppedProcesses === undefined ? {} : { stoppedProcesses }),
          })),
        }
      }
      try {
        const result = await createShellTool(jobs).execute(
          { command: 'echo ready; sleep 30', timeoutToBackground: true, timeoutMs: 10 },
          ctx,
        )
        expect(result.isError).toBeUndefined()
        expect(JSON.stringify(result)).toContain('same process continues')
        const id = jobs.list(ctx)[0]!.id
        const [list, output, kill] = createJobTools(jobs)
        expect(JSON.stringify(await list!.execute({}, ctx))).toContain(id)
        const pid = jobs.findLocalJob(ctx, id)?.pid
        expect(pid).toBeGreaterThan(1)
        const inspect = (id: number, field: string) =>
          execFileSync('ps', ['-p', String(id), '-o', field + '='], { encoding: 'utf8' }).trim()
        expect(Number(inspect(pid!, 'pgid'))).toBe(pid)
        expect(inspect(pid!, 'pgid')).not.toBe(inspect(process.pid, 'pgid'))
        expect(inspect(pid!, 'args')).not.toContain('echo ready')
        await release()
        await vi.waitFor(() => expect(jobs.output(ctx, id).stdout).toContain('ready'))
        expect(JSON.stringify(await output!.execute({ jobId: id }, ctx))).toContain('ready')
        expect((await output!.execute({ jobId: id }, context('other'))).isError).toBe(true)
        const receipt = {
          jobId: id,
          pid: expect.any(Number),
          terminalStatus: null,
          workerAlive: true,
          exitCode: null,
          signal: null,
          progressSamples: expect.arrayContaining([
            expect.objectContaining({ stream: 'stdout', bytes: expect.any(Number) }),
          ]),
        }
        expect((await list!.execute({}, ctx)).structured).toMatchObject({ jobs: [receipt] })
        const progress = await output!.execute({ jobId: id }, ctx)
        expect(progress.structured).toMatchObject(receipt)
        expect((progress.content[0] as { text: string }).text).toContain('"workerAlive":true')
        expect((await kill!.execute({ jobId: id }, ctx)).structured).toMatchObject({
          jobId: id,
          pid: receipt.pid,
          terminalStatus: 'killed',
          workerAlive: false,
          signal: 'SIGKILL',
          exitCode: 137,
        })
        expect(jobs.list(ctx)[0]?.status).toBe('killed')
        expect(jobs.list(ctx)[0]?.stoppedProcesses).toBe(stoppedProcesses)
        const [read] = createJobsServices(jobs)
        const snapshot = await read!.handler({ jobId: id }, { ...ctx, source: 'test', requestId: 'r' })
        expect(validateMethod('_agnes/v1/session.jobs.read', 'result', snapshot)).toMatchObject({ ok: true })
        expect(snapshot).toMatchObject({
          jobs: [{ id, status: 'killed' }],
          completions: [{ id, status: 'killed' }],
          job: { id, stdout: expect.stringContaining('ready'), status: 'killed' },
        })
        await jobs.closeSession(ctx.session.key, ctx.session.lane)
        expect(jobs.list(ctx)).toEqual([])
      } finally {
        await jobs.dispose()
      }
    },
  )
  it('launches explicit background jobs, adopts a repeated call and cleans running jobs on session end', async () => {
    const jobs = new ShellJobs()
    const ctx = context('close')
    try {
      const shell = createShellTool(jobs)
      const started = await shell.execute({ command: 'sleep 30', background: true }, ctx)
      expect(started.isError).toBeUndefined()
      expect(started.structured).toMatchObject({
        jobId: jobs.list(ctx)[0]!.id,
        status: 'running',
        exit_code: null,
        timed_out: false,
      })
      expect(started.details).toEqual(started.structured)
      await shell.execute({ command: 'sleep 30', background: true }, ctx)
      expect(jobs.list(ctx)).toHaveLength(1)
      await jobs.closeSession(ctx.session.key)
      expect(jobs.list(ctx)).toEqual([])
    } finally {
      await jobs.dispose()
    }
  })
  // compile-compcert and install-windows-3.11: `nohup make &` in a foreground command was reaped
  // the moment its shell ended. Children the command backgrounds are now the job: the call returns
  // when the command's own shell is done, and they keep running under job_kill and session close.
  it('keeps what a command starts with & or nohup running as its job, and returns when the command ends', async () => {
    const jobs = new ShellJobs()
    const ctx = context('detached')
    ctx.sandbox.openProcess = async ({ argv, cwd }) => legacyProcess(ctx, [...argv], cwd ?? ctx.cwd)
    const shell = createShellTool(jobs)
    try {
      const started = Date.now()
      const r = await shell.execute({ command: 'nohup sleep 30 >/dev/null 2>&1 & echo started; exit 3' }, ctx)
      expect(Date.now() - started).toBeLessThan(900)
      const text = (r.content[0] as { text: string }).text
      expect(text).toContain('started')
      expect(text).toContain('[exit 3]')
      expect(text).toContain('keep running as background job')
      expect(text).not.toContain('AGH_FG')
      const job = jobs.findLocalJob(ctx, (r.details as { jobId: string }).jobId)
      expect(job).toMatchObject({ status: 'running', code: null })
      expect((await jobs.kill(ctx, job!.id)).status).toBe('killed')

      // An ordinary command is unchanged: its code, its output and nothing of the wrapper.
      Object.assign(ctx.session, { toolUseId: 'plain' })
      const plain = await shell.execute({ command: 'echo out; echo err >&2; false' }, ctx)
      expect((plain.content[0] as { text: string }).text).toMatch(/^out\n\n\[stderr\]\nerr\n/)
      // The output is already above the advice, so it points there rather than at job_output.
      expect((plain.content[0] as { text: string }).text).toContain(
        '\nCommand failed; inspect the output and current state, correct the command/arguments, then retry.\n[exit 1]',
      )
      expect((plain.content[0] as { text: string }).text).not.toContain('job_output')
      expect(JSON.stringify(plain)).not.toContain('AGH_FG')
      expect(plain.details).toMatchObject({ status: 'failed', code: 1 })
    } finally {
      await jobs.dispose()
    }
  })
  it('takes a query that found nothing as its answer, in the session shell and in a fresh one', async () => {
    const jobs = new ShellJobs()
    const ctx = context('query')
    const shell = createShellTool(jobs)
    const run = async (toolUseId: string, args: Record<string, unknown>) => {
      Object.assign(ctx.session, { toolUseId })
      const { isError, content, details } = await shell.execute(args as never, ctx)
      return { isError, text: (content[0] as { text: string }).text, details }
    }
    try {
      for (const [index, over] of [{}, { persistent: false }].entries()) {
        const miss = await run(`miss-${index}`, { command: 'grep nowhere /dev/null', ...over })
        expect(miss.isError).toBeUndefined()
        expect(miss.text.trim()).toBe('[exit 1]')
        expect(miss.details).toMatchObject({ code: 1 })
        const trouble = await run(`trouble-${index}`, { command: 'grep nowhere /no/such/file', ...over })
        expect(trouble.isError).toBe(true)
        expect(trouble.text).toMatch(/Command failed; .*\n\[exit 2\]$/)
        const list = await run(`list-${index}`, { command: 'grep nowhere /dev/null | cat; false', ...over })
        expect(list.isError).toBe(true)
      }
      // A shell the query ended with is lost state, which the model has to hear of as a failure.
      const reset = await run('reset', { command: 'set -e' })
      expect(reset.isError).toBeUndefined()
      const lost = await run('lost', { command: 'test -e /no/such/file' })
      expect(lost).toMatchObject({ isError: true })
      expect(lost.text).toContain('shell state reset')
    } finally {
      await jobs.dispose()
    }
  })
  // `agh -p` started a server the task asked for, said it would be left running, and closing the
  // session at exit killed it. Jobs an unattended turn listed as still running are now let go at
  // close; anything else is still stopped.
  it('lets the jobs an unattended turn listed outlive session close, and still stops the rest', async () => {
    const jobs = new ShellJobs()
    const ctx = context('kept')
    ctx.sandbox.openProcess = (request) => openLocalProcess({ ...request, cwd: request.cwd ?? ctx.cwd })
    const dir = mkdtempSync(join(tmpdir(), 'agh-kept-'))
    const shell = createShellTool(jobs)
    const hooks = jobHooks(jobs)
    const hook = { session: ctx.session, signal: new AbortController().signal, unattended: true }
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
      // Detached by the command itself in the session shell, and one that keeps writing to both outputs,
      // enough on stderr to fill a pipe nobody reads.
      await shell.execute({ command: `nohup sleep 300 >/dev/null 2>&1 & echo $! > ${dir}/a.pid` }, ctx)
      Object.assign(ctx.session, { toolUseId: 'b' })
      await shell.execute(
        {
          command: `(i=0; while :; do echo tick; printf '%04096d' 1 >&2; i=$((i+1)); echo $i > ${dir}/b.count; sleep 0.01; done) & echo $! > ${dir}/b.pid; wait`,
          background: true,
        },
        ctx,
      )
      // One that closed its stdout and keeps writing to stderr, so a single pipe is left to drain.
      Object.assign(ctx.session, { toolUseId: 'd' })
      await shell.execute(
        {
          command: `exec >/dev/null; (while :; do echo err >&2; sleep 0.1; done) & echo $! > ${dir}/d.pid; wait`,
          background: true,
        },
        ctx,
      )
      await vi.waitFor(() => expect(pid('a.pid') && pid('b.pid') && pid('d.pid')).toBeGreaterThan(0))
      pids.push(pid('a.pid'), pid('b.pid'), pid('d.pid'))
      const stopping = { turn: 1, step: 2, proposedReason: 'completed' as const }
      const listed = (await hooks.turn_stopping(stopping, hook as never)) as { action: string; note: string }
      expect(listed.action).toBe('continue')
      expect(listed.note).toContain('nobody will stop them after your answer')
      expect(listed.note).not.toContain('will be stopped')
      // Started after the list: the model was never told it would be left running.
      Object.assign(ctx.session, { toolUseId: 'c' })
      await shell.execute({ command: `sleep 300 & echo $! > ${dir}/c.pid; wait`, background: true }, ctx)
      await vi.waitFor(() => expect(pid('c.pid')).toBeGreaterThan(0))
      pids.push(pid('c.pid'))
      // The extension is disposed of while the session closes; that must not stop what the close keeps.
      await Promise.all([hooks.shutdown({ reason: 'close' }, hook as never), jobs.dispose()])
      expect(jobs.list(ctx)).toEqual([])
      await vi.waitFor(() => expect(alive(pid('c.pid'))).toBe(false))
      // Well past the Host letting go of its pipes, the writer has not died of a closed one.
      await new Promise((done) => setTimeout(done, 1500))
      expect([alive(pid('a.pid')), alive(pid('b.pid')), alive(pid('d.pid'))]).toEqual([true, true, true])
      const written = pid('b.count')
      await vi.waitFor(() => expect(pid('b.count')).toBeGreaterThan(written))
    } finally {
      for (const value of pids)
        try {
          process.kill(value, 'SIGKILL')
        } catch {
          /* already gone */
        }
      await jobs.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stops every job at close when the session is attended, and one the model killed stays killed', async () => {
    const jobs = new ShellJobs()
    const ctx = context('attended')
    ctx.sandbox.openProcess = (request) => openLocalProcess({ ...request, cwd: request.cwd ?? ctx.cwd })
    const dir = mkdtempSync(join(tmpdir(), 'agh-attended-'))
    const shell = createShellTool(jobs)
    const hooks = jobHooks(jobs)
    const hook = { session: ctx.session, signal: new AbortController().signal }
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
      await shell.execute({ command: `sleep 300 & echo $! > ${dir}/a.pid; wait`, background: true }, ctx)
      await vi.waitFor(() => expect(pid('a.pid')).toBeGreaterThan(0))
      pids.push(pid('a.pid'))
      const stopping = { turn: 1, step: 2, proposedReason: 'completed' as const }
      expect(await hooks.turn_stopping(stopping, hook as never)).toEqual({ action: 'stop' })
      await hooks.shutdown({ reason: 'close' } as never, hook as never)
      expect(jobs.list(ctx)).toEqual([])
      await vi.waitFor(() => expect(alive(pid('a.pid'))).toBe(false))
    } finally {
      for (const value of pids)
        try {
          process.kill(value, 'SIGKILL')
        } catch {
          /* already gone */
        }
      await jobs.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
  // A daemon such as nginx forks, moves to its own session and keeps the command's stderr. The
  // command's shell ended, yet its output never reached end of file: the call said the job kept
  // running and job_kill waited out the tool's time limit.
  it('ends a command whose detached daemon keeps its output, and job_kill returns quickly', async () => {
    const jobs = new ShellJobs()
    // Long enough a foreground wait for the output to be let go a second after the shell exits.
    const ctx = fakeToolContext({ cwd: tmpdir(), sessionKey: 'daemon', timeoutMs: 5_000 })
    ctx.sandbox.confine = async (argv) => argv
    ctx.sandbox.openProcess = async ({ argv, cwd }) => legacyProcess(ctx, [...argv], cwd ?? ctx.cwd)
    const daemon = `perl -e 'use POSIX; $| = 1; pipe(my $r, my $w); if (my $pid = fork) { close $w; <$r>; print "daemon:$pid\\n"; exit 0 } close $r; POSIX::setsid(); print $w "1\\n"; close $w; sleep 30'`
    const [, , kill] = createJobTools(jobs)
    const text = (result: { content: unknown[] }) => (result.content[0] as { text: string }).text
    const pids: number[] = []
    try {
      let started = Date.now()
      const ended = text(await createShellTool(jobs).execute({ command: daemon, persistent: false }, ctx))
      pids.push(Number(/daemon:(\d+)/.exec(ended)?.[1]))
      expect(Date.now() - started).toBeLessThan(2_500)
      expect(ended).toContain('[exit 0]')
      expect(ended).toContain('still held its output')
      expect(ended).not.toContain('keep running as background job')
      expect(ended).not.toContain('AGH_FG')
      const [done] = jobs.list(ctx)
      expect(done).toMatchObject({ status: 'completed', code: 0, detachedOutput: true })
      started = Date.now()
      expect(text(await kill!.execute({ jobId: done!.id }, ctx))).toContain(`${done!.id}: completed`)
      expect(Date.now() - started).toBeLessThan(500)

      // Stopping a command that is still running ends at once too, though the daemon keeps the pipe.
      Object.assign(ctx.session, { toolUseId: 'running' })
      await createShellTool(jobs).execute({ command: `${daemon}; sleep 30`, background: true }, ctx)
      const running = jobs.list(ctx).find((job) => job.id !== done!.id)!
      await vi.waitFor(() => expect(jobs.output(ctx, running.id).stdout).toMatch(/daemon:\d+/))
      pids.push(Number(/daemon:(\d+)/.exec(jobs.output(ctx, running.id).stdout)?.[1]))
      started = Date.now()
      const killed = text(await kill!.execute({ jobId: running.id }, ctx))
      expect(Date.now() - started).toBeLessThan(2_500)
      expect(killed).toContain(`${running.id}: killed`)
      expect(killed).toContain('left the process running')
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
    const jobs = new ShellJobs()
    const ctx = fakeToolContext({ cwd: tmpdir(), sessionKey: 'logging-daemon', timeoutMs: 5_000 })
    ctx.sandbox.confine = async (argv) => argv
    ctx.sandbox.openProcess = async ({ argv, cwd }) => legacyProcess(ctx, [...argv], cwd ?? ctx.cwd)
    const daemon = `perl -e 'use POSIX; $| = 1; if (my $pid = fork) { print "daemon:$pid\\n"; exit 0 } POSIX::setsid(); for (1..150) { print STDERR "tick\\n"; select(undef, undef, undef, 0.2) }'`
    const text = (result: { content: unknown[] }) => (result.content[0] as { text: string }).text
    let pid = 0
    try {
      const ended = text(await createShellTool(jobs).execute({ command: daemon, persistent: false }, ctx))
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
    const jobs = new ShellJobs()
    const ctx = fakeToolContext({ cwd: tmpdir(), sessionKey: 'stuck-provider', timeoutMs: 10_000 })
    ctx.sandbox.confine = async (argv) => argv
    ctx.sandbox.openProcess = async ({ argv, cwd }) => ({
      ...(await legacyProcess(ctx, [...argv], cwd ?? ctx.cwd)),
      exited: new Promise(() => undefined),
    })
    try {
      const started = Date.now()
      const text = (await createShellTool(jobs).execute({ command: 'echo done', persistent: false }, ctx))
        .content[0] as {
        text: string
      }
      expect(Date.now() - started).toBeLessThan(3_000)
      expect(text.text).toContain('done')
    } finally {
      await jobs.dispose()
    }
  }, 15_000)
  it('says when a command ended its own shell with a signal', async () => {
    const jobs = new ShellJobs()
    const ctx = context('self-kill')
    ctx.sandbox.openProcess = async ({ argv, cwd }) => legacyProcess(ctx, [...argv], cwd ?? ctx.cwd)
    try {
      const r = await createShellTool(jobs).execute(
        { command: 'echo before; kill -TERM $$; echo after' },
        ctx,
      )
      const text = (r.content[0] as { text: string }).text
      expect(text).toContain("[the command's shell was ended by SIGTERM, which AGH did not send.")
      expect(text).not.toContain('after')
      expect(r).toMatchObject({ exitCode: 143, signal: 'SIGTERM', timedOut: false, providerExecuted: true })
      expect(r.structured).toMatchObject({
        exitCode: 143,
        signal: 'SIGTERM',
        terminatedBySignal: true,
        shellStateReset: true,
      })
    } finally {
      await jobs.dispose()
    }
  })
  it('refuses before spawning if confinement is unavailable', async () => {
    const jobs = new ShellJobs()
    const ctx = context('deny')
    ctx.sandbox.confine = async () => {
      throw new Error('sandbox denied')
    }
    const result = await createShellTool(jobs).execute({ command: 'echo unsafe', background: true }, ctx)
    expect(result.isError).toBe(true)
    expect(jobs.list(ctx)).toEqual([])
  })
})

describe.skipIf(process.platform === 'win32')('persistent shells', () => {
  it('falls back to a fresh command when the default interpreter cannot spawn', async () => {
    const ctx = context('missing-interpreter')
    ctx.sandbox.confine = async (argv) => (argv[0] === 'bash' ? ['/nonexistent/agh-test-bash'] : argv)
    const jobs = new ShellJobs()
    try {
      const result = await createShellTool(jobs).execute({ command: 'printf "%s" "$WORKSPACE"' }, ctx)
      expect(result).toMatchObject({ providerExecuted: true, exitCode: 0, structured: { stdout: ctx.cwd } })
      expect(jobs.list(ctx)).toHaveLength(1)
    } finally {
      await jobs.dispose()
    }
  })

  it('keeps completion frames on the original streams after redirection and close', async () => {
    const jobs = new ShellJobs()
    const dir = mkdtempSync(join(tmpdir(), 'agh-bash-redir-'))
    const ctx = fakeToolContext({ cwd: dir, sessionKey: 'redirect', timeoutMs: 2000 })
    ctx.sandbox.confine = async (argv) => argv
    const tool = createShellTool(jobs)
    try {
      for (const [i, command] of [
        'saved=ok; exec > build.log; printf done',
        'exec 1>&- 2>&-',
        'test "$saved" = ok',
      ].entries()) {
        Object.assign(ctx.session, { toolUseId: String(i) })
        expect(await tool.execute({ command }, ctx)).toMatchObject({ exitCode: 0 })
      }
      expect(readFileSync(join(dir, 'build.log'), 'utf8')).toBe('done')
    } finally {
      await jobs.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reuses default interpreter state until a hard timeout and reports its loss', async () => {
    const jobs = new ShellJobs()
    const ctx = context('default-persistent')
    const tool = createShellTool(jobs)
    let call = 0
    const run = (command: string, timeoutMs?: number) => {
      Object.assign(ctx.session, { toolUseId: String(++call) })
      return tool.execute({ command, ...(timeoutMs ? { timeoutMs } : {}) }, ctx)
    }
    try {
      const first = await run('shopt -s nullglob; pushd / >/dev/null; export CHECK=kept')
      expect(first.isError).toBeUndefined()
      expect(
        (await run('shopt -q nullglob && printf "%s:%s:%s:%s" "$PWD" "$CHECK" "$WORKSPACE" "$AGH_WORKSPACE"'))
          .structured,
      ).toMatchObject({ stdout: '/:kept:' + ctx.cwd + ':' + ctx.cwd, stderr: '', exitCode: 0 })
      const expired = await run('printf partial; printf diagnostic >&2; sleep 30', 100)
      expect(expired).toMatchObject({
        isError: true,
        structured: {
          stdout: 'partial',
          stderr: 'diagnostic',
          timedOut: true,
          exitCode: 124,
          shellStateReset: true,
        },
      })
      expect((await run('printf "%s" "${CHECK-unset}"')).structured).toMatchObject({
        stdout: 'unset',
        shellStateReset: true,
        shellStateResetReason: expect.any(String),
      })
    } finally {
      await jobs.dispose()
    }
  })
  it.each(['bash', 'zsh'] as const)(
    'retains cwd, env and variables in %s; serializes jobs and kills busy commands',
    async (shell) => {
      const jobs = new ShellJobs()
      const ctx = context('persistent-' + shell)
      ctx.sandbox.confine = async (argv) => argv
      const command = createShellTool(jobs)
      let call = 0
      const run = async (text: string, extra = {}) => {
        Object.assign(ctx.session, { toolUseId: 'persistent-call-' + call++ })
        return command.execute({ command: text, persistent: true, shell, ...extra }, ctx)
      }
      try {
        const first = await run('cd /; export AGH_TEST_VALUE=kept; agh_local=local; printf first')
        expect(first.isError).toBeUndefined()
        const sessionId = (first.details as { sessionId: string }).sessionId
        const next = await run('printf "%s/%s/%s" "$PWD" "$AGH_TEST_VALUE" "$agh_local"')
        expect(JSON.stringify(next)).toContain('//kept/local')
        expect((next.details as { sessionId: string }).sessionId).toBe(sessionId)
        const fresh = await run(
          shell === 'bash' ? 'printf "%s" "$BASH_VERSION"' : 'printf "%s" "$ZSH_VERSION"',
          { persistent: false },
        )
        expect(fresh.structured).toMatchObject({ exitCode: 0, stdout: expect.stringMatching(/^\d/) })
        expect(fresh.structured).not.toHaveProperty('sessionId')
        const invalidCwd = await run('printf should-not-run', { cwd: '/unreadable' })
        expect(invalidCwd.isError).toBe(true)
        const busy = await run('printf ready; sleep 30', { timeoutToBackground: true, timeoutMs: 10 })
        expect(busy.isError).toBeUndefined()
        expect((await run('printf too-early')).isError).toBe(true)
        const jobId = (busy.details as { jobId: string }).jobId
        expect((await jobs.kill(ctx, jobId)).status).toBe('killed')
        expect(jobs.list(ctx).find((job) => job.id === sessionId)?.status).toBe('killed')
        expect(jobs.completions(ctx).some((job) => job.id === jobId)).toBe(true)
        expect((await run('echo fresh')).isError).toBeUndefined()
        await jobs.dispose()
        const reloaded = await run('printf "%s" "${AGH_TEST_VALUE-unset}"')
        expect(reloaded.isError).toBeUndefined()
        expect(JSON.stringify(reloaded)).toContain('unset')
        await expect(jobs.wait(context('foreign'), sessionId, 0)).rejects.toThrow('JOB_NOT_FOUND')
      } finally {
        await jobs.dispose()
      }
    },
  )
})

describe.skipIf(process.platform === 'win32')('native PTY tool receipts', () => {
  const nativeContext = (key: string) => {
    const ctx = context(key)
    ctx.sandbox.openProcess = (request) => openLocalProcess({ ...request, cwd: request.cwd ?? ctx.cwd })
    return ctx
  }
  it('correlates prompt, line, EOT and exit on the same PTY without waiting out a long read', async () => {
    const jobs = new ShellJobs()
    const ctx = nativeContext('interactive')
    const [open, read, send] = createPtyTools(jobs)
    try {
      const opened = await open!.execute({ shell: 'bash' }, ctx)
      const { jobId } = opened.structured as { jobId: string }
      const write = async (text: string, id: string) => {
        Object.assign(ctx.session, { toolUseId: id })
        return (await send!.execute({ jobId, text }, ctx)).structured
      }
      expect(
        await write(
          `stty -echo; PS1='READY> '; printf 'LINE> '; IFS= read -r line; printf 'got[%s] EOF> ' "$line"; IFS= read -r rest || printf 'finished:%s\\n' "$line"\n`,
          'launch',
        ),
      ).toMatchObject({
        inputSeq: 1,
        state: 'awaiting_input',
        inputToolUseId: 'launch',
      })
      const line = await write('volume-42\n', 'answer')
      expect(line).toMatchObject({
        jobId,
        inputSeq: 2,
        inputToolUseId: 'answer',
        state: 'awaiting_input',
        outputAfterInput: { inputSeq: 2, stdout: expect.stringContaining('got[volume-42] EOF> ') },
      })
      const started = Date.now()
      const snapshot = await read!.execute({ jobId, waitMs: 60_000 }, { ...ctx, timeoutMs: 60_100 })
      expect(Date.now() - started).toBeLessThan(2000)
      expect(snapshot.structured).toMatchObject({ inputSeq: 2, state: 'awaiting_input' })
      expect(await write('\u0004', 'eot')).toMatchObject({
        inputSeq: 3,
        inputToolUseId: 'eot',
        eofInput: true,
        state: 'awaiting_input',
        outputAfterInput: { stdout: expect.stringContaining('finished:volume-42') },
      })
      await write('exit 7\n', 'exit')
      await expect
        .poll(async () => (await read!.execute({ jobId }, ctx)).structured)
        .toMatchObject({
          inputSeq: 4,
          state: 'exited',
          exitCode: 7,
          signal: null,
        })
    } finally {
      await jobs.dispose()
    }
  })

  it('reports output EOF before exit and joins a leader whose descendant holds the slave', async () => {
    const jobs = new ShellJobs()
    const ctx = nativeContext('pty-eof')
    const openProcess = ctx.sandbox.openProcess!
    const [open, read, send] = createPtyTools(jobs)
    try {
      const launch = async (script: string) => {
        const result = await open!.execute({ shell: 'bash' }, ctx)
        const { jobId } = result.structured as { jobId: string }
        await send!.execute({ jobId, text: script + '\n' }, ctx)
        return jobId
      }
      // Launch a session leader that closes every slave descriptor, then stays alive.
      ctx.sandbox.openProcess = (request) =>
        openProcess({
          ...request,
          argv: [
            process.execPath,
            '-e',
            "const fs=require('node:fs'); for (const fd of [0,1,2]) fs.closeSync(fd); setTimeout(() => {}, 20000)",
          ],
        })
      const { structured } = await open!.execute({ shell: 'bash' }, ctx)
      const eof = (structured as { jobId: string }).jobId
      ctx.sandbox.openProcess = openProcess
      await expect
        .poll(async () => (await read!.execute({ jobId: eof }, ctx)).structured, { interval: 5 })
        .toMatchObject({
          state: 'eof',
          exitCode: null,
        })
      await jobs.signal(ctx, eof, 'SIGTERM')
      await expect
        .poll(async () => (await read!.execute({ jobId: eof }, ctx)).structured)
        .toMatchObject({
          state: 'exited',
          exitCode: 143,
          signal: 'SIGTERM',
        })
      const held = await launch(`exec sh -c 'trap "" HUP; sleep 20 & printf "terminal %s\\n" tail; exit 17'`)
      await expect
        .poll(async () => (await read!.execute({ jobId: held }, ctx)).structured, { timeout: 2000 })
        .toMatchObject({
          state: 'exited',
          exitCode: 17,
          outputAfterInput: { stdout: expect.stringContaining('terminal tail') },
        })
    } finally {
      await jobs.dispose()
    }
  })
})
