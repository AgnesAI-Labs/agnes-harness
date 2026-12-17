import { resolve } from 'node:path'
import { checkToolDef, type ProcessExit, type ProcessOutput } from '@agnes/extension-api'
import { Value } from '@sinclair/typebox/value'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../../testkit/tool-context.js'
import { boundedOutput, taskTail } from '../../../jobs/src/min/shell.js'
import { minTasksFor } from '../../../jobs/src/min/tasks.js'
import { OUTPUT_OMITTED } from '../../../jobs/src/output-capture.js'
import { ShellJobs } from '../../../jobs/src/registry.js'
import { shellArguments } from '../../src/min/aliases.js'
import { ShellModelParams, ShellParams } from '../../src/min/schemas.js'
import { createShellTool } from '../../src/min/shell.js'
import { SHELL_SENTINEL } from '../../src/tools/shell.js'

const textOf = (r: { content: { type: string }[] }): string =>
  (r.content[0] as { type: 'text'; text: string }).text

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** The shell tool over one process the test drives. Timers are fake, so a wait ends when the test says. */
function setup(opts: { timeoutMs?: number; shell?: 'posix' | 'powershell' } = {}) {
  vi.useFakeTimers()
  const ac = new AbortController()
  // The job registry resolves cwd with the host's path rules, as the registry tests do.
  const ctx = {
    ...fakeToolContext({ timeoutMs: opts.timeoutMs ?? 1_800_000, cwd: resolve('/work/proj') }),
    signal: ac.signal,
  }
  if (opts.shell) Object.assign(ctx.platform, { shell: opts.shell })
  const jobs = new ShellJobs()
  const tasks = minTasksFor(jobs)
  const opened: { argv: readonly string[]; script?: string }[] = []
  let emit: (output: ProcessOutput) => void = () => {}
  let finish: (exit: ProcessExit) => void = () => {}
  const close = vi.fn(async () => finish({ code: -1 }))
  ctx.sandbox.openProcess = async (request) => {
    opened.push({
      argv: request.argv,
      ...(request.oneShotScript === undefined ? {} : { script: request.oneShotScript }),
    })
    return {
      enforcement: { level: 'none', scope: [] },
      exited: new Promise((done) => {
        finish = done
      }),
      onOutput: (listener) => {
        emit = listener
        return () => {}
      },
      write: async () => {},
      resize: async () => {},
      signal: async () => {},
      close,
    }
  }
  return {
    ctx,
    jobs,
    tasks,
    ac,
    close,
    opened,
    tool: createShellTool(jobs),
    emit: (text: string, stream: 'stdout' | 'stderr' = 'stdout') => emit({ stream, text }),
    finish: (exit: ProcessExit) => finish(exit),
  }
}

describe('shell definition', () => {
  it('shows the model three parameters and a description with no session values in it', () => {
    const tool = createShellTool(new ShellJobs())
    expect(checkToolDef(tool).ok).toBe(true)
    expect(tool.meta).toMatchObject({
      isDestructive: true,
      isOpenWorld: true,
      replay: 'never',
      commandArg: 'command',
    })
    expect(tool.modelParameters).toBe(ShellModelParams)
    expect(tool.parameters).toBe(ShellParams)
    expect(Object.keys(ShellModelParams.properties)).toEqual(['command', 'timeout', 'background'])
    expect(ShellModelParams.required).toEqual(['command'])
    expect(tool.description).toBe(
      'Run a command in the session shell, which is bash where bash is installed. Each call is a new process that starts in the workspace directory; nothing carries over between calls, so use `cd dir && command` to run elsewhere. Standard output and standard error are returned together in the order written, followed by the exit status. Long output is cut to its beginning and end, and the full output is saved to a file whose path is given. A command still running at the timeout continues as a background task, and so does any process a command leaves running with `&`; background: true starts the command as one. Standard input is closed and there is no terminal, so interactive programs do not work.',
    )
  })

  it('accepts a number or a boolean written as a string, and refuses the parameters it no longer has', () => {
    expect(Value.Check(ShellParams, { command: 'ls', timeout: '30', background: 'true' })).toBe(true)
    expect(Value.Check(ShellParams, { command: 'ls', timeout: 30, background: false })).toBe(true)
    for (const gone of [
      'description',
      'timeoutMs',
      'cwd',
      'timeoutToBackground',
      'persistent',
      'shell',
      'sessionId',
    ])
      expect(Value.Check(ShellParams, { command: 'ls', [gone]: 'x' })).toBe(false)
    expect(Value.Check(ShellParams, { command: 'ls', timeout: 0 })).toBe(false)
    expect(Value.Check(ShellParams, { command: '' })).toBe(false)
  })
})

describe('shell results', () => {
  it('returns the output and the exit status with the time taken, and nothing else', async () => {
    const h = setup()
    try {
      const pending = h.tool.execute({ command: 'make' }, h.ctx)
      await vi.advanceTimersByTimeAsync(1_200)
      h.emit('compiling\n')
      h.emit('warning: unused\n', 'stderr')
      h.emit('done')
      h.finish({ code: 0 })
      const result = await pending
      expect(textOf(result)).toBe('compiling\nwarning: unused\ndone\n[exit 0 in 1.2s]')
      expect(result).toMatchObject({ providerExecuted: true, exitCode: 0, signal: null, timedOut: false })
      expect(result.isError).toBeUndefined()
      expect(result.details).toMatchObject({
        status: 'completed',
        exitCode: 0,
        stdout: 'compiling\nwarning: unused\ndone',
        stderr: '',
      })
      expect(result.details).toEqual(result.structured)
    } finally {
      await h.tasks.dispose()
    }
  })

  it.each([1, 2, 127])('reports exit %i as the command result, not as a failed call', async (code) => {
    const h = setup()
    try {
      const pending = h.tool.execute({ command: 'grep -q needle haystack' }, h.ctx)
      await vi.advanceTimersByTimeAsync(0)
      h.finish({ code })
      const result = await pending
      expect(textOf(result)).toBe(`[exit ${code} in 0.0s]`)
      expect(result.isError).toBeUndefined()
      expect(result).toMatchObject({ exitCode: code, details: { status: 'failed' } })
      expect(result.details).not.toHaveProperty('code')
    } finally {
      await h.tasks.dispose()
    }
  })

  it('says what the harness did or saw: a sandbox refusal, and processes it stopped', async () => {
    const h = setup()
    try {
      const pending = h.tool.execute({ command: 'touch /etc/x' }, h.ctx)
      await vi.advanceTimersByTimeAsync(0)
      h.emit('touch: /etc/x: Operation not permitted\n')
      h.finish({ code: 1, sandboxDenial: 'permission', stoppedProcesses: 2 })
      const result = await pending
      // Core reads the refusal from these fields and reports the policy denial.
      expect(result).toMatchObject({
        isError: true,
        details: { sandbox_denial: 'permission', code: 'SHELL_EXIT', exitCode: 1 },
      })
      expect(textOf(result)).toMatch(
        /^touch: \/etc\/x: Operation not permitted\n\[stopped 2 descendant process\(es\) still running when the command ended; [^\n]*\]\n\[exit 1 in 0\.0s\]$/,
      )
    } finally {
      await h.tasks.dispose()
    }
  })

  it('runs through the Host interpreter placeholder where the shell is not POSIX, one stream in arrival order', async () => {
    const h = setup({ shell: 'powershell' })
    try {
      const pending = h.tool.execute({ command: 'Get-ChildItem' }, h.ctx)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.opened).toEqual([{ argv: [SHELL_SENTINEL, 'Get-ChildItem'] }])
      h.emit('a.txt\n')
      h.emit('access denied: b\n', 'stderr')
      h.emit('c.txt\n')
      h.finish({ code: 0 })
      expect(textOf(await pending)).toBe('a.txt\naccess denied: b\nc.txt\n[exit 0 in 0.0s]')
    } finally {
      await h.tasks.dispose()
    }
  })
})

describe('shell timeout and background', () => {
  it.each([
    [undefined, 120_000, '120'],
    [30, 30_000, '30'],
    ['45', 45_000, '45'],
  ] as const)(
    'timeout=%s waits %ims, then the same process continues as a background task',
    async (timeout, waitMs, shown) => {
      const h = setup()
      try {
        let returned = false
        const pending = h.tool
          .execute({ command: 'pnpm test', ...(timeout === undefined ? {} : { timeout }) }, h.ctx)
          .then((result) => {
            returned = true
            return result
          })
        await vi.advanceTimersByTimeAsync(0)
        h.emit('suite 1 ok\n')
        await vi.advanceTimersByTimeAsync(waitMs - 1)
        expect(returned).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        const result = await pending
        const log = h.tasks.findTask(h.ctx, 't1')?.logPath
        expect(log).toMatch(/tasks[\\/]t1\.log$/)
        expect(textOf(result)).toBe(
          `suite 1 ok\n[still running after ${shown}s; now background task t1. Its result will be delivered when it ends; do not wait or poll. Log: ${log}. To end it early: stop t1]`,
        )
        expect(result.isError).toBeUndefined()
        expect(result.details).toMatchObject({ taskId: 't1', status: 'running', exitCode: null })
        expect(h.close).not.toHaveBeenCalled()
        expect(h.tasks.findTask(h.ctx, 't1')?.status).toBe('running')
      } finally {
        await h.tasks.dispose()
      }
    },
  )

  it('waits the maximum for a longer request, and says so', async () => {
    const h = setup()
    try {
      const pending = h.tool.execute({ command: 'apt-get install -y big', timeout: 900 }, h.ctx)
      await vi.advanceTimersByTimeAsync(600_000)
      expect(textOf(await pending)).toMatch(
        /^\[timeout 900s is over the maximum; 600s was used\]\n\[still running after 600s; now background task t1\. /,
      )
    } finally {
      await h.tasks.dispose()
    }
  })

  it('starts a background task at once, without waiting on it', async () => {
    const h = setup()
    try {
      const result = await h.tool.execute({ command: 'pnpm dev', background: 'true' }, h.ctx)
      const log = h.tasks.findTask(h.ctx, 't1')?.logPath
      expect(textOf(result)).toBe(
        `[background task t1 started. Its result will be delivered when it ends; do not wait or poll. Log: ${log}. To end it early: stop t1]`,
      )
      expect(result.details).toMatchObject({ taskId: 't1', status: 'running' })
    } finally {
      await h.tasks.dispose()
    }
  })

  it('ends the wait with half of the usable time left in a turn that has a time limit', async () => {
    const h = setup()
    try {
      // 10 minutes left of a 40-minute turn: a 2-minute margin, then half of the remaining 8.
      const ctx = { ...h.ctx, turnTimeLimit: { timeLimitMs: 2_400_000, deadlineAt: Date.now() + 600_000 } }
      const pending = h.tool.execute({ command: 'make world', timeout: 600 }, ctx)
      await vi.advanceTimersByTimeAsync(240_000)
      expect(textOf(await pending)).toMatch(/^\[still running after 240s; now background task t1\. /)
      expect(h.close).not.toHaveBeenCalled()
    } finally {
      await h.tasks.dispose()
    }
  })

  it('stops the command when the call is cancelled', async () => {
    const h = setup()
    try {
      const pending = h.tool.execute({ command: 'sleep 1000' }, h.ctx)
      await vi.advanceTimersByTimeAsync(10)
      h.ac.abort(new Error('turn cancelled'))
      expect(await pending).toMatchObject({ isError: true, details: { code: 'SHELL_CANCELLED' } })
      expect(h.close).toHaveBeenCalled()
      expect(h.jobs.list(h.ctx)[0]?.status).toBe('killed')
    } finally {
      await h.tasks.dispose()
    }
  })

  it('reports a session without a command backend as a failed call, and runs nothing', async () => {
    const ctx = fakeToolContext({ cwd: resolve('/work/proj') })
    const jobs = new ShellJobs()
    ctx.sandbox.openProcess = async () => {
      throw Object.assign(new Error('SANDBOX_UNAVAILABLE: no process port'), { code: 'SANDBOX_UNAVAILABLE' })
    }
    try {
      const result = await createShellTool(jobs).execute({ command: 'ls' }, ctx)
      expect(result).toMatchObject({ isError: true, details: { code: 'SHELL_JOB_BACKEND_UNAVAILABLE' } })
      expect(ctx.calls.exec).toEqual([])
    } finally {
      await minTasksFor(jobs).dispose()
    }
  })
})

describe('shell output limits', () => {
  const job = (stdout: string, extra: Record<string, unknown> = {}) => ({
    stdout,
    outputBytes: Buffer.byteLength(stdout),
    logPath: '/s/tasks/c0001.log',
    ...extra,
  })

  it('returns output within the limits whole', () => {
    expect(boundedOutput(job('a\nb\n'), 100)).toBe('a\nb\n')
    expect(boundedOutput(job('no newline'), 100)).toBe('no newline\n')
    expect(boundedOutput(job(''), 100)).toBe('')
  })

  it('keeps whole lines from both ends within the byte limit and counts what is left out', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${String(i).padStart(3, '0')}\n`).join('')
    const shown = boundedOutput(job(lines), 200)
    const [head, note, ...tail] = shown.split(
      /(\[[\d,]+ bytes omitted; full output: \/s\/tasks\/c0001\.log\]\n)/,
    )
    // Eleven 9-byte lines fit in each half of 200 bytes; the twelfth would not.
    expect(head).toBe(lines.slice(0, 99))
    expect(tail.join('')).toBe(lines.slice(-99))
    expect(note).toBe('[702 bytes omitted; full output: /s/tasks/c0001.log]\n')
  })

  it('holds many short lines to the line limit', () => {
    const shown = boundedOutput(job('x\n'.repeat(5000)), 32_768, 2000)
    expect(shown).toBe(
      `${'x\n'.repeat(1000)}[6,000 bytes omitted; full output: /s/tasks/c0001.log]\n${'x\n'.repeat(1000)}`,
    )
  })

  it('cuts inside a line only when one line alone is over the limit, never inside a character', () => {
    const shown = boundedOutput(job('中'.repeat(400)), 100)
    expect(shown).toBe(
      `${'中'.repeat(16)}\n[1,104 bytes omitted; full output: /s/tasks/c0001.log]\n${'中'.repeat(16)}\n`,
    )
  })

  it('counts what the in-memory capture dropped as left out too', () => {
    const stdout = `first\nhal${OUTPUT_OMITTED}f\nlast\n`
    const shown = boundedOutput(job(stdout, { omittedAt: { stdout: 9 }, outputBytes: 5_000_000 }), 1000)
    expect(shown).toBe('first\nhal\n[4,999,984 bytes omitted; full output: /s/tasks/c0001.log]\nf\nlast\n')
  })

  it('shows the end of a task output on whole lines with the file that holds all of it', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `row ${i}\n`).join('')
    expect(taskTail(job(lines, { logPath: '/s/tasks/t1.log' }), 20)).toBe(
      'row 48\nrow 49\n[full output: /s/tasks/t1.log]',
    )
    expect(taskTail(job('', { logPath: '/s/tasks/t1.log' }))).toBe('[full output: /s/tasks/t1.log]')
  })
})

// Additions over the reference: argument names other harnesses use, and a timeout sent in
// milliseconds. None of them is shown to the model.
describe('shell argument aliases and millisecond timeouts', () => {
  const stillRunning = (seconds: number, log: string | undefined) =>
    `[still running after ${seconds}s; now background task t1. Its result will be delivered when it ends; do not wait or poll. Log: ${log}. To end it early: stop t1]`

  it('keeps every alias out of the schema the model is shown', () => {
    expect(Object.keys(ShellModelParams.properties)).toEqual(['command', 'timeout', 'background'])
    for (const alias of ['cmd', 'run_in_background', 'timeout_ms'])
      expect(Value.Check(ShellModelParams, { command: 'ls', [alias]: alias === 'cmd' ? 'ls' : 1 })).toBe(
        false,
      )
    expect(createShellTool(new ShellJobs()).meta.invalidArgumentLimit).toBe(5)
  })

  it.each([
    [{ timeout: 5 }, 5],
    [{ timeout: 999 }, 999],
    [{ timeout: 1000 }, 1],
    [{ timeout: 30000 }, 30],
    [{ timeout: '30000' }, 30],
    [{ timeout: 700 }, 700],
    [{ timeout_ms: 30000 }, 30],
    [{ timeout_ms: '45000' }, 45],
    [{ timeout_ms: 250 }, 1],
    [{ timeout_ms: 900000 }, 900],
    [{ timeout: 5, timeout_ms: 30000 }, 5],
    [{}, undefined],
  ] as const)('reads %j as a timeout of %s seconds', (given, seconds) => {
    expect(shellArguments({ command: 'ls', ...given })).toEqual({
      command: 'ls',
      ...(seconds === undefined ? {} : { timeout: seconds }),
    })
  })

  it.each([
    [{ timeout: 30000 }, 30],
    [{ timeout_ms: 30000 }, 30],
    [{ timeout: 5 }, 5],
  ] as const)(
    'waits for %j exactly %i seconds before the command moves to the background',
    async (given, seconds) => {
      const h = setup()
      try {
        let returned = false
        const pending = h.tool.execute({ command: 'pnpm test', ...given }, h.ctx).then((result) => {
          returned = true
          return result
        })
        await vi.advanceTimersByTimeAsync(seconds * 1000 - 1)
        expect(returned).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        expect(textOf(await pending)).toBe(stillRunning(seconds, h.tasks.findTask(h.ctx, 't1')?.logPath))
      } finally {
        await h.tasks.dispose()
      }
    },
  )

  it('holds a timeout of 700 to the 600-second maximum, in the reference wording', async () => {
    const h = setup()
    try {
      let returned = false
      const pending = h.tool.execute({ command: 'make world', timeout: 700 }, h.ctx).then((result) => {
        returned = true
        return result
      })
      await vi.advanceTimersByTimeAsync(600_000 - 1)
      expect(returned).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(textOf(await pending)).toBe(
        `[timeout 700s is over the maximum; 600s was used]\n${stillRunning(600, h.tasks.findTask(h.ctx, 't1')?.logPath)}`,
      )
    } finally {
      await h.tasks.dispose()
    }
  })

  it('takes cmd for command and gives the result the real name gives', async () => {
    const run = async (args: Record<string, unknown>) => {
      const h = setup()
      try {
        const pending = h.tool.execute(args as never, h.ctx)
        await vi.advanceTimersByTimeAsync(1_200)
        h.emit('ok\n')
        h.finish({ code: 3 })
        const result = await pending
        const { jobId: _jobId, ...details } = result.details as Record<string, unknown>
        return { text: textOf(result), exitCode: result.exitCode, details, script: h.opened[0]?.script }
      } finally {
        await h.tasks.dispose()
      }
    }
    const named = await run({ command: 'make check' })
    const aliased = await run({ cmd: 'make check' })
    expect(named.text).toBe('ok\n[exit 3 in 1.2s]')
    expect(named.script).toContain("eval 'make check' </dev/null")
    // The supervision mark in the script is random per call; everything else is the same.
    const unmarked = (script: string | undefined) => script?.replaceAll(/AGH_FG_[0-9a-f]{8}:/g, '')
    expect({ ...aliased, script: unmarked(aliased.script) }).toEqual({
      ...named,
      script: unmarked(named.script),
    })
  })

  it('takes run_in_background for background', async () => {
    const started = async (args: Record<string, unknown>) => {
      const h = setup()
      try {
        const result = await h.tool.execute(args as never, h.ctx)
        const log = h.tasks.findTask(h.ctx, 't1')?.logPath
        return textOf(result).replace(String(log), '<log>')
      } finally {
        await h.tasks.dispose()
      }
    }
    const named = await started({ command: 'pnpm dev', background: true })
    expect(named).toBe(
      '[background task t1 started. Its result will be delivered when it ends; do not wait or poll. Log: <log>. To end it early: stop t1]',
    )
    expect(await started({ command: 'pnpm dev', run_in_background: true })).toBe(named)
    expect(await started({ command: 'pnpm dev', run_in_background: 'true' })).toBe(named)
  })

  it('lets the real name win when a call carries both', async () => {
    expect(
      shellArguments({
        command: 'real',
        cmd: 'alias',
        timeout: 5,
        timeout_ms: 30000,
        background: false,
        run_in_background: true,
      }),
    ).toEqual({ command: 'real', timeout: 5, background: false })
    const h = setup()
    try {
      const pending = h.tool.execute(
        { command: 'real', cmd: 'alias', background: false, run_in_background: true } as never,
        h.ctx,
      )
      await vi.advanceTimersByTimeAsync(0)
      h.finish({ code: 0 })
      expect(textOf(await pending)).toBe('[exit 0 in 0.0s]')
      expect(h.opened[0]?.script).toContain("eval 'real' </dev/null")
    } finally {
      await h.tasks.dispose()
    }
  })

  it('refuses a call with no command under either name, in the kernel wording, and runs nothing', async () => {
    const h = setup()
    try {
      const result = await h.tool.execute({ timeout: 5 } as never, h.ctx)
      expect(result).toEqual({
        content: [
          {
            type: 'text',
            text: 'tool arguments do not match the registered schema: /command: missing required parameter. Retry with complete arguments matching the tool schema.',
          },
        ],
        isError: true,
        details: { code: 'TOOL_ARGS_INVALID' },
      })
      expect(h.opened).toEqual([])
    } finally {
      await h.tasks.dispose()
    }
  })

  it('still refuses what the reference schema refuses: unknown fields, empty and wrong-typed values', () => {
    for (const bad of [
      { command: 'ls', description: 'x' },
      { cmd: '' },
      { cmd: 5 },
      { command: 'ls', timeout_ms: 0 },
      { command: 'ls', timeout_ms: 'soon' },
      { command: 'ls', run_in_background: 'yes' },
    ])
      expect(Value.Check(ShellParams, bad)).toBe(false)
    for (const good of [
      { cmd: 'ls' },
      { command: 'ls', timeout_ms: 30000 },
      { command: 'ls', timeout_ms: '30000', run_in_background: 'false' },
    ])
      expect(Value.Check(ShellParams, good)).toBe(true)
  })

  // The kernel refuses a hard-blocked command by reading the argument the tool declared, `command`.
  // A command sent as `cmd` is not seen there, so the tool applies the same rule itself.
  it('refuses a hard-blocked command sent under the alias, as the kernel refuses it under the name', async () => {
    const h = setup()
    try {
      const result = await h.tool.execute({ cmd: 'rm -rf /' } as never, h.ctx)
      expect(result).toEqual({
        content: [
          {
            type: 'text',
            text: 'Refused: this command is hard-blocked (recursive delete of the root or home directory) and cannot be approved',
          },
        ],
        isError: true,
        details: { code: 'POLICY_HARD_BLOCKED' },
      })
      expect(h.opened).toEqual([])
    } finally {
      await h.tasks.dispose()
    }
  })
})
