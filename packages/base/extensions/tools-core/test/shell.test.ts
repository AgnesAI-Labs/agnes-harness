import { resolve } from 'node:path'
import { checkToolDef, type HookContext, type ProcessExit, type ProcessOutput } from '@agnes/extension-api'
import { Value } from '@sinclair/typebox/value'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { createJobTools, jobHooks } from '../../jobs/src/index.js'
import { ShellJobs } from '../../jobs/src/registry.js'
import { OUTPUT_LIMITS, parseSpillLocator } from '../src/guards/output.js'
import { createShellTool, SHELL_SENTINEL } from '../src/tools/shell.js'

// Compatibility foreground executor for hosts without a session job registry.
const shellTool = createShellTool()

const textOf = (r: { content: { type: string }[] }): string =>
  (r.content[0] as { type: 'text'; text: string }).text

describe('shell observation window with a live job registry', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })
  function setup(windowMs?: number) {
    vi.useFakeTimers()
    const ac = new AbortController()
    // The job registry resolves cwd with the host's path rules, as the registry tests do.
    const ctx = {
      ...fakeToolContext({ timeoutMs: 1_800_000, cwd: resolve('/work/proj') }),
      signal: ac.signal,
    }
    const jobs = new ShellJobs()
    let emit: (output: ProcessOutput) => void = () => {}
    let finish: (exit: ProcessExit) => void = () => {}
    const close = vi.fn(async () => {
      finish({ code: 0 })
    })
    ctx.sandbox.openProcess = async () => ({
      enforcement: { level: 'none', scope: [] },
      exited: new Promise((resolve) => {
        finish = resolve
      }),
      onOutput: (listener) => {
        emit = listener
        return () => {}
      },
      write: async () => {},
      resize: async () => {},
      signal: async () => {},
      close,
    })
    return {
      ctx,
      jobs,
      ac,
      close,
      tool: createShellTool(jobs, windowMs),
      emit: (output: ProcessOutput) => emit(output),
      finish: (exit: ProcessExit) => finish(exit),
    }
  }
  it.each([
    [10_000, 10_000],
    [30_000, 30_000],
    [undefined, 300_000],
  ] as const)(
    'window=%s returns at %s with captured output, preserving the same readable service',
    async (windowMs, expected) => {
      const h = setup(windowMs)
      try {
        let returned = false
        const pending = h.tool
          .execute(
            {
              command: 'serve',
              ...(windowMs === undefined ? { timeoutToBackground: true } : {}),
              timeoutMs: 600_000,
            },
            h.ctx,
          )
          .then((result) => {
            returned = true
            return result
          })
        await vi.advanceTimersByTimeAsync(0)
        h.emit({ stream: 'stdout', text: 'server ready\n' })
        h.emit({ stream: 'stderr', text: 'startup warning\n' })
        await vi.advanceTimersByTimeAsync(expected - 1)
        expect(returned).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        const result = await pending
        expect(result.structured).toMatchObject({ status: 'running' })
        expect(textOf(result)).toContain('server ready\n\n[stderr]\nstartup warning')
        expect(textOf(result)).not.toContain('[exit ')
        const id = h.jobs.list(h.ctx)[0]!.id
        expect(result.details).toMatchObject({ jobId: id, status: 'running' })
        h.emit({ stream: 'stdout', text: 'request handled\n' })
        const output = createJobTools(h.jobs).find((tool) => tool.name === 'job_output')!
        expect(textOf(await output.execute({ jobId: id }, h.ctx))).toContain('request handled')
        const hookCtx: HookContext = { ...h.ctx, replayed: false, unattended: true }
        const hooks = jobHooks(h.jobs)
        const stop = { turn: 1, step: 1, proposedReason: 'completed' as const }
        expect(await hooks.turn_stopping(stop, hookCtx)).toMatchObject({ action: 'continue' })
        expect(await hooks.turn_stopping(stop, hookCtx)).toEqual({ action: 'stop' })
        expect(h.jobs.list(h.ctx)[0]?.status).toBe('running')
        expect(h.close).not.toHaveBeenCalled()
        h.finish({ code: 0 })
        await vi.advanceTimersByTimeAsync(0)
        expect(await h.jobs.wait(h.ctx, id, 0)).toMatchObject({
          status: 'completed',
          stdout: 'server ready\nrequest handled\n',
        })
      } finally {
        await h.jobs.dispose()
      }
    },
  )
  it('collapses shell and incremental job output only when enabled, with capture gaps', async () => {
    const h = setup(10_000)
    h.ctx.collapseRepeatedOutput = true
    try {
      const pending = h.tool.execute({ command: 'logs' }, h.ctx)
      await vi.advanceTimersByTimeAsync(0)
      h.emit({ stream: 'stdout', text: 'compiling source file\n'.repeat(100) })
      await vi.advanceTimersByTimeAsync(10_000)
      const shell = await pending
      expect(textOf(shell)).toContain('… repeated')
      const id = h.jobs.list(h.ctx)[0]!.id
      const output = createJobTools(h.jobs)[1]!
      const initial = await output.execute({ jobId: id }, h.ctx)
      expect(textOf(initial)).toContain('… repeated')
      const cursor = (initial.structured as { cursor: string }).cursor
      h.emit({ stream: 'stdout', text: '中😀' })
      h.emit({ stream: 'stderr', text: 'new error' })
      const delta = await output.execute({ jobId: id, cursor }, h.ctx)
      const [streams, status] = textOf(delta).split('\n[job]\n')
      expect(streams).toBe('中😀\n[stderr]\nnew error')
      const [receipt, timing] = status!.split('\n')
      expect(JSON.parse(receipt!)).toMatchObject({ jobId: id, workerAlive: true, terminalStatus: null })
      expect(timing).toBe('[running for 0m10s; exit pending]')
      // What a cursor returns starts anywhere in the output, so it is given as it is.
      h.emit({ stream: 'stdout', text: '\n' + 'compiling source file\n'.repeat(100) })
      const more = await output.execute(
        { jobId: id, cursor: (delta.structured as { cursor: string }).cursor },
        h.ctx,
      )
      expect(textOf(more)).toContain('compiling source file\n'.repeat(100))
      expect(
        (
          await output.execute(
            { jobId: id, cursor },
            { ...h.ctx, session: { ...h.ctx.session, lane: 'other' } },
          )
        ).isError,
      ).toBe(true)
      h.emit({ stream: 'stdout', text: '中'.repeat(1_400_000) })
      const gap = await output.execute(
        { jobId: id, cursor: (delta.structured as { cursor: string }).cursor },
        h.ctx,
      )
      expect(gap.structured).toMatchObject({ gap: true })
      expect(textOf(gap)).toContain('output gap')
      expect(textOf(gap)).not.toContain('�')
      const next = await output.execute(
        { jobId: id, cursor: (gap.structured as { cursor: string }).cursor },
        h.ctx,
      )
      expect(textOf(next)).not.toContain('中')
      expect(next.structured).toMatchObject({ gap: false })
    } finally {
      await h.jobs.dispose()
    }
  })

  describe('with collapsing on', () => {
    const numbers = JSON.stringify(
      Array.from({ length: 128 }, (_, i) => i * 7),
      null,
      2,
    )
    const log = Array.from({ length: 1000 }, (_, i) => `building module ${i + 1}\n`).join('')
    type Setup = ReturnType<typeof setup>
    /** Start a one-shot command, let it print, and return its pending result. */
    const print = async (h: Setup, stdout: string, args: Record<string, unknown> = {}) => {
      const pending = h.tool.execute({ command: 'report', persistent: false, ...args }, h.ctx)
      await vi.advanceTimersByTimeAsync(0)
      h.emit({ stream: 'stdout', text: stdout })
      return pending
    }
    const foreground = async (h: Setup, stdout: string, code = 0) => {
      const pending = print(h, stdout)
      await vi.advanceTimersByTimeAsync(0)
      h.finish({ code })
      await vi.advanceTimersByTimeAsync(0)
      return pending
    }
    const moved = async (h: Setup, stdout: string) => {
      const pending = print(h, stdout, { timeoutMs: 1000, timeoutToBackground: true })
      await vi.advanceTimersByTimeAsync(1000)
      return pending
    }
    const jobOutput = async (h: Setup, stdout: string) => {
      const { jobId } = (await moved(h, stdout)).details as { jobId: string }
      const output = createJobTools(h.jobs).find((tool) => tool.name === 'job_output')!
      return output.execute({ jobId }, h.ctx)
    }
    const withoutJobs = (h: Setup, stdout: string, timedOut: boolean) => {
      h.ctx.exec = async () => ({ code: timedOut ? -1 : 1, stdout, stderr: '', truncated: false, timedOut })
      return shellTool.execute({ command: 'report' }, h.ctx)
    }
    const paths: [string, (h: Setup, stdout: string) => ReturnType<typeof shellTool.execute>][] = [
      ['a foreground command', foreground],
      ['a failed foreground command', (h, stdout) => foreground(h, stdout, 3)],
      [
        'a foreground command stopped at its timeout',
        async (h, stdout) => {
          const pending = print(h, stdout, { timeoutMs: 1000 })
          await vi.advanceTimersByTimeAsync(1000)
          return pending
        },
      ],
      ['a command moved to the background', moved],
      ['job_output', jobOutput],
      ['a command on a host without session jobs', (h, stdout) => withoutJobs(h, stdout, false)],
      ['a command stopped on a host without session jobs', (h, stdout) => withoutJobs(h, stdout, true)],
    ]

    // The receipt around the output makes the whole text invalid JSON, so the raw output decides.
    it.each(paths)('keeps a JSON result of %s whole, and still collapses its log', async (_name, run) => {
      const results = []
      const records = Array.from({ length: 128 }, (_, id) => JSON.stringify({ id, value: id * 2 })).join('\n')
      for (const stdout of [`${numbers}\n`, `${log}error: missing invoice_id\n`, `${records}\n`]) {
        const h = setup()
        h.ctx.collapseRepeatedOutput = true
        try {
          results.push(textOf(await run(h, stdout)))
        } finally {
          await h.jobs.dispose()
          vi.useRealTimers()
        }
      }
      const [json, collapsed, jsonLines] = results
      expect(jsonLines).toContain(records)
      expect(json).toContain(numbers)
      expect(json).not.toContain('repeated')
      expect(collapsed).toContain('building module 1\n… repeated ')
      expect(collapsed).toContain('error: missing invoice_id')
      expect(collapsed!.length).toBeLessThan(log.length / 4)
    })

    it.each(paths)(
      'leaves %s whole when the typed result guard cannot offer the original',
      async (_name, run) => {
        const h = setup()
        h.ctx.collapseRepeatedOutput = true
        // The typed result pipeline receives the rendered blocks, with no artifact locator for the original.
        Object.assign(h.ctx, {
          [Symbol.for('agnes.context.resultGuard.v1')]: async (content: unknown) => ({ content, cut: false }),
        })
        try {
          const lines = log.slice(0, log.lastIndexOf('\n', 3000) + 1)
          expect(textOf(await run(h, lines))).toContain(lines.trimEnd())
        } finally {
          await h.jobs.dispose()
        }
      },
    )

    // The capture dropped its middle, so no stored copy could give the lines back.
    it('gives output cut by the capture limit as its ordinary head and tail', async () => {
      const h = setup()
      h.ctx.collapseRepeatedOutput = true
      try {
        const text = textOf(await foreground(h, 'compiling source file\n'.repeat(160_000)))
        expect(text).toMatch(/^compiling source file\ncompiling source file\n/)
        expect(text).toContain('[truncated: ')
        expect(text).not.toContain('repeated')
      } finally {
        await h.jobs.dispose()
      }
    })

    it('stores the original of a log that ends in JSON, and names it', async () => {
      const results = []
      for (const collapse of [false, true]) {
        const h = setup()
        h.ctx.collapseRepeatedOutput = collapse
        try {
          const result = await foreground(h, `${log.slice(0, 2000)}\n${numbers}\n`)
          results.push({ result, ctx: h.ctx })
        } finally {
          await h.jobs.dispose()
          vi.useRealTimers()
        }
      }
      const [plain, collapsed] = results
      const text = textOf(collapsed!.result)
      expect(text).toContain('… repeated ')
      const locator = /repeated output collapsed; full output stored at (artifact:\/\/\S+)\./.exec(text)?.[1]
      const stored = await collapsed!.ctx.artifacts.get(parseSpillLocator(locator!)!)
      expect(new TextDecoder().decode(stored)).toBe(textOf(plain!.result))
      expect(textOf(plain!.result)).toContain(numbers)
    })
  })

  // build-ocaml: the model asked job_output to wait 120 s, was refused at 60 s, and polled the same
  // build eight times. One wait now covers five minutes and still ends when the job does.
  it('lets job_output wait up to five minutes, returning as soon as the job ends', async () => {
    const h = setup()
    try {
      const output = createJobTools(h.jobs).find((tool) => tool.name === 'job_output')!
      expect(Value.Check(output.parameters, { jobId: 'j', waitMs: 300_000 })).toBe(true)
      expect(Value.Check(output.parameters, { jobId: 'j', waitMs: 300_001 })).toBe(false)
      expect(output.description).toContain('waits up to 5 minutes')
      const started = await h.tool.execute({ command: 'make world', background: true }, h.ctx)
      const jobId = (started.structured as { jobId: string }).jobId
      let returned = false
      const full = output.execute({ jobId, waitMs: 300_000 }, h.ctx).then((result) => {
        returned = true
        return result
      })
      await vi.advanceTimersByTimeAsync(299_999)
      expect(returned).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(textOf(await full)).toContain('[running for 5m00s; exit pending]')
      const start = Date.now()
      const early = output.execute({ jobId, waitMs: 300_000 }, h.ctx)
      await vi.advanceTimersByTimeAsync(10_000)
      h.finish({ code: 0 })
      await vi.advanceTimersByTimeAsync(0)
      expect(textOf(await early)).toContain('[completed; exit 0]')
      expect(Date.now() - start).toBe(10_000)
    } finally {
      await h.jobs.dispose()
    }
  })
  it('returns on a fast exit without spending the observation window', async () => {
    const h = setup(10_000)
    try {
      const start = Date.now()
      const pending = h.tool.execute({ command: 'fast', persistent: false }, h.ctx)
      await vi.advanceTimersByTimeAsync(0)
      h.emit({ stream: 'stdout', text: 'done' })
      h.finish({ code: 0 })
      await vi.advanceTimersByTimeAsync(0)
      const result = await pending
      expect(result.details).toMatchObject({ status: 'completed', code: 0 })
      expect(textOf(result)).toContain('done\n[exit 0]')
      expect(Date.now() - start).toBe(0)
    } finally {
      await h.jobs.dispose()
    }
  })
  it('bounds the running snapshot with explicit truncation and a retained tail', async () => {
    const h = setup(10_000)
    try {
      const pending = h.tool.execute({ command: 'logs' }, h.ctx)
      await vi.advanceTimersByTimeAsync(0)
      h.emit({ stream: 'stdout', text: 'HEAD\n' + 'x'.repeat(100_000) + '\nTAIL' })
      await vi.advanceTimersByTimeAsync(10_000)
      const result = await pending
      expect(textOf(result)).toContain('HEAD')
      expect(textOf(result)).toContain('TAIL')
      expect(textOf(result)).toContain('[truncated:')
      expect(textOf(result).length).toBeLessThan(h.ctx.outputMaxBytes)
      expect(result.content.some((block) => block.type === 'ref')).toBe(true)
    } finally {
      await h.jobs.dispose()
    }
  })
  it('cancels an observed foreground job and keeps explicit termination deadlines', async () => {
    const h = setup(10_000)
    try {
      const pending = h.tool.execute({ command: 'long' }, h.ctx)
      await vi.advanceTimersByTimeAsync(0)
      h.ac.abort()
      expect((await pending).isError).toBe(true)
      expect(h.jobs.list(h.ctx)[0]?.status).toBe('killed')
      expect(h.close).toHaveBeenCalled()
    } finally {
      await h.jobs.dispose()
    }
    const terminating = setup(10_000)
    try {
      let returned = false
      const pending = terminating.tool
        .execute(
          { command: 'bounded', timeoutMs: 40_000, timeoutToBackground: false, persistent: false },
          terminating.ctx,
        )
        .then((result) => {
          returned = true
          return result
        })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(returned).toBe(false)
      await vi.advanceTimersByTimeAsync(30_000)
      expect((await pending).details).toMatchObject({ code: 'SHELL_TIMEOUT', exitCode: 124 })
      expect(terminating.jobs.list(terminating.ctx)[0]?.status).toBe('killed')
    } finally {
      await terminating.jobs.dispose()
    }
    const defaultKill = setup()
    try {
      const pending = defaultKill.tool.execute(
        { command: 'bounded', timeoutMs: 40_000, persistent: false },
        defaultKill.ctx,
      )
      await vi.advanceTimersByTimeAsync(40_000)
      const result = await pending
      expect(result.isError).toBe(true)
      expect(result.details).toMatchObject({ code: 'SHELL_TIMEOUT', exitCode: 124, timed_out: true })
      expect(defaultKill.jobs.list(defaultKill.ctx)[0]?.status).toBe('killed')
    } finally {
      await defaultKill.jobs.dispose()
    }
  })
})

describe('shell', () => {
  it('preserves foreground execution when the Host process port is unavailable', async () => {
    const ctx = fakeToolContext({ cwd: resolve('/work/proj') })
    ctx.sandbox.openProcess = async () => {
      throw Object.assign(new Error('external backend'), { code: 'SANDBOX_UNAVAILABLE' })
    }
    const result = await createShellTool(new ShellJobs()).execute({ command: 'echo ready' }, ctx)
    expect(result.isError, JSON.stringify(result)).toBeUndefined()
    expect(ctx.calls.exec).toHaveLength(1)
    expect(ctx.calls.exec[0]).toEqual([SHELL_SENTINEL, 'echo ready'])
  })

  it.each([
    ['SHELL_BUSY: wait for the running command before sending another', 'SHELL_BUSY', 'job_output'],
    ['unsupported shell; choose bash, zsh or pwsh', 'SHELL_INVALID_INTERPRETER', 'bash, zsh or pwsh'],
    ['shell session is closed or is not a persistent shell', 'SHELL_SESSION_CLOSED', 'omit sessionId'],
    ['session job limit reached; close a running job first', 'SHELL_JOB_LIMIT', 'job_kill'],
    ['job cwd must be readable', 'SHELL_CWD_UNREADABLE', 'accessible directory'],
    ['/private/secret-root sk-private-backend-value-123456789', 'SHELL_JOB_FAILED', 'current state'],
  ])('returns a bounded recovery action for %s', async (message, code, next) => {
    const jobs = new ShellJobs()
    vi.spyOn(jobs, 'start').mockRejectedValue(new Error(message))
    vi.spyOn(jobs, 'startPersistent').mockRejectedValue(new Error(message))
    const ctx = fakeToolContext()
    const result = await createShellTool(jobs).execute({ command: 'echo ready' }, ctx)
    expect(result.isError).toBe(true)
    expect(result.details).toMatchObject({ code })
    expect(textOf(result)).toContain(next)
    expect(JSON.stringify(result)).not.toContain('/private/secret-root')
    expect(JSON.stringify(result)).not.toContain('sk-private')
    expect(ctx.calls.exec).toEqual([])
    Object.assign(ctx.tools, { availability: () => ({ status: 'unavailable' }) })
    const restricted = await createShellTool(jobs).execute({ command: 'echo ready' }, ctx)
    expect(restricted.details).toMatchObject({ code })
    expect(textOf(restricted)).not.toMatch(/job_(?:list|kill|output)|\bls\b/)
  })

  it('says a started job ran when its result cannot be read, instead of that it could not start', async () => {
    const jobs = new ShellJobs()
    vi.spyOn(jobs, 'start').mockResolvedValue({ id: 'job-7' } as never)
    vi.spyOn(jobs, 'startPersistent').mockResolvedValue({ id: 'job-7' } as never)
    vi.spyOn(jobs, 'wait').mockRejectedValue(new Error('backend lost'))
    const result = await createShellTool(jobs).execute({ command: 'echo ready' }, fakeToolContext())
    expect(result.isError).toBe(true)
    expect(result.details).toMatchObject({ code: 'SHELL_JOB_UNREAD' })
    expect(textOf(result)).toContain('command started as job job-7')
    expect(textOf(result)).not.toContain('could not be started')
    const ctx = fakeToolContext()
    Object.assign(ctx.tools, { availability: () => ({ status: 'unavailable' }) })
    const restricted = await createShellTool(jobs).execute({ command: 'echo ready' }, ctx)
    expect(textOf(restricted)).toContain('command started as job job-7')
    expect(textOf(restricted)).not.toMatch(/job_output|job_list/)
  })

  it.each([
    [true, 'E_ACL_ACCESS_DENIED', 'WRITE_DAC and WRITE_OWNER', 5, 'E_ACL_ACCESS_DENIED, Win32 5'],
    [false, 'E_ACL_ACCESS_DENIED', 'WRITE_DAC and WRITE_OWNER', 5, 'E_ACL_ACCESS_DENIED, Win32 5'],
    [true, 'E_ACL_ACCESS_DENIED', 'use file tools', '/private/native-detail', 'E_ACL_ACCESS_DENIED'],
    [false, 'E_ACL_ACCESS_DENIED', 'use file tools', undefined, 'E_ACL_ACCESS_DENIED'],
    [
      true,
      'E_ACL_STALE_INHERITANCE',
      'review the parent and inherited permissions',
      undefined,
      'E_ACL_STALE_INHERITANCE',
    ],
    [true, 'E_ACL_ROOT_OVERLAP', 'agh doctor', undefined, 'E_ACL_ROOT_OVERLAP'],
    [false, 'E_ACL_STATE_UNSAFE', 'agh doctor', undefined, 'E_ACL_STATE_UNSAFE'],
    [true, 'E_POWERSHELL_UNAVAILABLE', 'AGNES_POWERSHELL=auto', undefined, 'E_POWERSHELL_UNAVAILABLE'],
    [false, 'E_POWERSHELL_UNAVAILABLE', 'AGNES_POWERSHELL=auto', 5, 'E_POWERSHELL_UNAVAILABLE, Win32 5'],
    [true, 'EIO', 'Check whether the command ran', 193, 'EIO, Win32 193'],
    [false, 'EIO', 'Check whether the command ran', 193, 'EIO, Win32 193'],
  ] as const)(
    'explains Windows setup failure with jobs=%s and code=%s',
    async (useJobs, code, advice, win32Code, diagnostic) => {
      const cause = Object.assign(new Error('/private/native-detail'), { win32Code })
      const denied = new Error('/private/setup-detail', { cause })
      Object.assign(denied, { code, ...(code.startsWith('E_ACL_') ? {} : { win32Code }) })
      const ctx = fakeToolContext({
        exec: () => {
          throw denied
        },
      })
      const jobs = new ShellJobs()
      vi.spyOn(jobs, 'start').mockRejectedValue(denied)
      vi.spyOn(jobs, 'startPersistent').mockRejectedValue(denied)
      ctx.sandbox.openProcess = async () => {
        throw denied
      }
      const result = await createShellTool(useJobs ? jobs : undefined).execute({ command: 'echo ready' }, ctx)
      expect(result.isError).toBe(true)
      const fields = typeof win32Code === 'number' ? { code, win32Code } : { code }
      expect(result.details).toEqual(fields)
      expect(result.structured).toEqual(fields)
      if (code === 'EIO') expect(textOf(result)).not.toContain('command did not start')
      else expect(textOf(result)).toContain('command did not start')
      expect(textOf(result)).toContain(`(${diagnostic})`)
      expect(textOf(result)).toContain(advice)
      expect(textOf(result)).not.toContain('/private/native-detail')
      expect(textOf(result)).not.toContain('/private/setup-detail')
    },
  )

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])(
    'identifies Windows curl TLS initialization with restricted=%s and jobs=%s',
    async (restricted, useJobs) => {
      const stderr = 'curl: (35) schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS (0x8009030e)'
      const ctx = fakeToolContext({ exec: () => ({ code: 35, stdout: '', stderr }) })
      ctx.sandbox.enforcement = () =>
        restricted
          ? {
              level: 'partial',
              scope: ['file'],
              boundary: {
                contract: 'windows-write-restricted-v1',
                fileWrite: 'acl-partial',
                fileRead: 'unrestricted',
                network: 'unrestricted',
                processTree: 'job-object',
              },
            }
          : { level: 'none', scope: [] }
      const jobs = new ShellJobs()
      const view = { id: 'job-tls', status: 'failed', stdout: '', stderr, code: 35 }
      vi.spyOn(jobs, 'start').mockResolvedValue({ ...view, status: 'running', code: null } as never)
      vi.spyOn(jobs, 'startPersistent').mockResolvedValue({ ...view, status: 'running', code: null } as never)
      vi.spyOn(jobs, 'wait').mockResolvedValue(view as never)
      const result = await createShellTool(useJobs ? jobs : undefined).execute(
        { command: 'curl.exe https://example.com' },
        ctx,
      )
      expect(result.isError).toBe(true)
      expect(textOf(result).includes('Node HTTPS client')).toBe(restricted)
      expect(textOf(result)).toContain('[exit 35]')
    },
  )

  it('has a complete definition with replay never', () => {
    expect(checkToolDef(shellTool)).toEqual({ ok: true })
    expect(shellTool.meta.replay).toBe('never')
    expect(shellTool.description).not.toMatch(/bash|powershell|windows|posix/i)
  })

  it('describes session jobs and their control tools', () => {
    expect(shellTool.description).not.toMatch(/background=true|poll the returned job/i)
    expect(shellTool.description).toContain('timeoutToBackground')
    expect(shellTool.description).toContain('after 5 minutes')
    // A finished background job is announced, so sleeping between polls only spends steps.
    expect(shellTool.description).toContain(
      'You are told when a background job finishes, so do not sleep and poll for it; call job_output (it can wait up to 5 minutes) only when you are blocked on the result.',
    )
  })

  it('declares itself destructive, open-world and left to the command policy for approval', () => {
    expect(shellTool.meta).toEqual({
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: 'never',
      commandArg: 'command',
      costHint: {},
      deferLoading: false,
      requiresApproval: undefined,
    })
  })

  it('runs through ctx.exec with the shell sentinel and default timeout', async () => {
    const ctx = fakeToolContext({ exec: (cmd) => ({ code: 0, stdout: `ran ${cmd[1]}`, stderr: '' }) })
    const r = await shellTool.execute({ command: 'echo hi' }, ctx)
    expect(ctx.calls.exec[0]).toEqual([SHELL_SENTINEL, 'echo hi'])
    expect(ctx.calls.execOpts[0]).toEqual({
      cwd: ctx.cwd,
      timeoutMs: ctx.timeoutMs,
      env: { PYTHONUNBUFFERED: '1', PYTHONUTF8: '1', WORKSPACE: ctx.cwd, AGH_WORKSPACE: ctx.cwd },
    })
    expect(r.isError).toBeUndefined()
    expect(r.structured).toMatchObject({ exitCode: 0, timed_out: false })
    expect(r.content[0]).toEqual({ type: 'text', text: 'ran echo hi\n[exit 0]' })
  })

  it('marks non-zero exit as error and includes stderr', async () => {
    const ctx = fakeToolContext({ exec: () => ({ code: 2, stdout: '', stderr: 'boom' }) })
    const r = await shellTool.execute({ command: 'false' }, ctx)
    expect(r.isError).toBe(true)
    expect(r.content[0]).toEqual({
      type: 'text',
      text: '[stderr]\nboom\nCommand failed; inspect the output and current state, correct the command/arguments, then retry.\n[exit 2]',
    })
  })

  // grep, rg, diff, cmp, test and [ answer "no" with exit code 1 and report trouble with 2 or more.
  // Read as a failed command, "no match" sent the model looking for a mistake it had not made.
  it.each([
    ['grep word file', true],
    ["grep 'w*' 'file[1]'", true],
    ['grep word *', false],
    ['grep word ~/file', false],
    ['rg word src/?.ts', false],
    ['cmp file[12] other', false],
    ["grep -rnE 'foo(bar|baz)$' src", true],
    ['rg -n "two words" .', true],
    ['  diff a b  ', true],
    ['cmp a b', true],
    ['test -s out.txt', true],
    ['[ -e f ]', true],
    // Anything else can end with 1 for another reason, so it stays a failure.
    ['make', false],
    ['grep word file | sort', false],
    ['false | grep word', false],
    ['test -f a && make', false],
    ['cd src && grep word file', false],
    ['test -e f || make', false],
    ['grep word file; false', false],
    ['grep word file &', false],
    ['grep word file\nfalse', false],
    ['grep $(cat words) file', false],
    ['grep `cat words` file', false],
    ['grep "$(cat words)" file', false],
    ['grep $WORD file', false],
    ['diff <(a) <(b)', false],
    ['grep word file 2>/dev/null', false],
    ['grep word < file', false],
    ['(grep word file)', false],
    ['! grep word file', false],
    ['[ -e f', false],
    ['grep "word file', false],
    // These keep the command's own errors quiet, so an empty stderr says nothing.
    ['grep -rs word file', false],
    ['rg --no-messages word', false],
    ['cmp -s a b', false],
    ['greps word file', false],
    ['grep', false],
  ])('reads exit code 1 of %j as an answer only where it can be nothing else', async (command, answer) => {
    const run = async (result: { code: number; stderr?: string; truncated?: boolean }, shell = 'posix') => {
      const ctx = fakeToolContext({ exec: () => ({ stdout: '', stderr: '', ...result }) })
      Object.assign(ctx.platform, { shell })
      return shellTool.execute({ command }, ctx)
    }
    const r = await run({ code: 1 })
    if (answer) expect(r.content[0]).toEqual({ type: 'text', text: '[exit 1]' })
    else expect(textOf(r)).toMatch(/^Command failed; .*\n\[exit 1\]$/)
    expect(r.isError).toBe(answer ? undefined : true)
    expect(r.exitCode).toBe(1)
    expect((r.details as { code?: string }).code).toBe(answer ? undefined : 'SHELL_EXIT')
    for (const failed of [
      await run({ code: 2 }),
      await run({ code: 1, stderr: 'grep: file: Permission denied' }),
      await run({ code: 1, truncated: true }),
      await run({ code: 1 }, 'powershell'),
    ]) {
      expect(failed.isError).toBe(true)
      expect(textOf(failed)).toContain('Command failed')
    }
  })

  it('marks a negative exit code as a failure, not a success', async () => {
    // Runners report a signal death as a negative code. Only exactly zero is a success; anything
    // else, in either direction, has to reach the model as a failed call.
    const ctx = fakeToolContext({ exec: () => ({ code: -1, stdout: 'partial', stderr: '' }) })
    const r = await shellTool.execute({ command: 'killed' }, ctx)
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain('partial\n')
    expect(textOf(r)).toContain('current state')
    expect(textOf(r)).toMatch(/\[exit unknown\]$/)
    expect(r.details).toMatchObject({ code: 'SHELL_EXIT', exitCode: null })
  })

  it('normalizes a negative POSIX signal number without mistaking a normal nonzero exit for a signal', async () => {
    for (const [code, exitCode, signal] of [
      [-15, 143, 'SIGTERM'],
      [1, 1, null],
    ] as const) {
      const ctx = fakeToolContext({ exec: () => ({ code, stdout: 'out', stderr: 'err' }) })
      const result = await shellTool.execute({ command: 'build' }, ctx)
      expect(result).toMatchObject({
        isError: true,
        exitCode,
        signal,
        timedOut: false,
        providerExecuted: true,
        structured: { stdout: 'out', stderr: 'err', terminatedBySignal: signal !== null },
      })
    }
  })

  it('reports an exit code of zero with no output at all', async () => {
    const ctx = fakeToolContext()
    expect(textOf(await shellTool.execute({ command: 'true' }, ctx))).toBe('[exit 0]')
  })

  it('passes a caller cwd through unchanged', async () => {
    const ctx = fakeToolContext()
    await shellTool.execute({ command: 'ls', cwd: '../elsewhere' }, ctx)
    // Not resolved or rewritten here: whatever confines the command must see the directory that was
    // actually asked for.
    expect(ctx.calls.execOpts[0]?.cwd).toBe('../elsewhere')
    const reviewed = resolve('/work/elsewhere')
    await shellTool.execute(
      { command: 'ls', cwd: '../elsewhere' },
      { ...ctx, fs: { ...ctx.fs, resolveResource: async () => reviewed } },
    )
    expect(ctx.calls.execOpts[1]?.cwd).toBe(reviewed)
  })

  it('says the output was cut short when the sandbox cut it short', async () => {
    const ctx = fakeToolContext({ exec: () => ({ code: 0, stdout: 'partial', stderr: '', truncated: true }) })
    expect(textOf(await shellTool.execute({ command: 'yes' }, ctx))).toBe(
      'partial\n[exit 0] [output truncated by sandbox]',
    )
  })

  it('bounds long output through the output guard', async () => {
    const ctx = fakeToolContext({
      exec: () => ({ code: 0, stdout: 'z'.repeat(OUTPUT_LIMITS.maxBytes + 1), stderr: '' }),
    })
    const r = await shellTool.execute({ command: 'cat big' }, ctx)
    expect(textOf(r)).toContain('[truncated')
    expect(textOf(r).length).toBeLessThanOrEqual(OUTPUT_LIMITS.maxBytes)
    expect(r.content[1]).toMatchObject({ type: 'ref' })
  })

  it('reports a command that could not be started as an error rather than throwing', async () => {
    const ctx = fakeToolContext({
      exec: () => {
        throw new Error('sandbox refused to launch')
      },
    })
    const r = await shellTool.execute({ command: 'rm -rf /' }, ctx)
    expect(r.isError).toBe(true)
    expect(r.details).toMatchObject({ code: 'SHELL_START_FAILED' })
    expect(textOf(r)).toContain('check the selected interpreter and cwd')
    expect(textOf(r)).toContain('could not be started')
  })

  it('returns a result rather than letting a hostile store rejection escape execute()', async () => {
    // Same boundary as read: the guard is called outside the `try` around `ctx.exec`, so a throw
    // while describing a store failure would leave `execute()` altogether.
    const ctx = fakeToolContext({
      exec: () => ({ code: 0, stdout: 'z'.repeat(OUTPUT_LIMITS.maxBytes + 1), stderr: '' }),
    })
    ctx.artifacts.put = () => Promise.reject(Object.create(null))
    const r = await shellTool.execute({ command: 'yes' }, ctx)
    expect(textOf(r)).toContain('could not be stored')
    expect(r.isError).toBeUndefined()
  })
})

// The command line reaches the interpreter exactly as the model wrote it. Anything this tool added,
// removed or split would either execute something nobody asked for, or hide from the policy layer
// what is about to run.
describe('shell does not widen what it executes', () => {
  it('passes the command as one argv element, whatever it contains', async () => {
    const ctx = fakeToolContext()
    for (const command of [
      'echo "a b"; rm -rf /tmp/x && echo `whoami`',
      'printf "%s\\n" $HOME',
      'grep -r "needle" . | head -1',
      'echo one\necho two',
      "sed -i '' 's/a/b/' f",
      // A NUL is passed on as written rather than stripped: sanitising it here would change the
      // command line without saying so, and rejecting it is the host's call, not this tool's.
      'echo \u0000 nul',
    ]) {
      const before = ctx.calls.exec.length
      await shellTool.execute({ command }, ctx)
      expect(ctx.calls.exec[before], command).toEqual([SHELL_SENTINEL, command])
    }
  })

  it('never puts anything else on the argv', async () => {
    const ctx = fakeToolContext()
    await shellTool.execute({ command: 'ls', cwd: '/tmp', timeoutMs: 10 }, ctx)
    expect(ctx.calls.exec[0]).toHaveLength(2)
    expect(ctx.calls.exec[0]?.[0]).toBe('$SHELL')
  })

  it('does not mistake a sentinel inside the command for the interpreter slot', async () => {
    const ctx = fakeToolContext()
    await shellTool.execute({ command: 'echo $SHELL' }, ctx)
    expect(ctx.calls.exec[0]).toEqual(['$SHELL', 'echo $SHELL'])
  })

  it('lets the caller shorten the timeout but not lengthen it past the host limit', async () => {
    const ctx = fakeToolContext({ timeoutMs: 1000 })
    await shellTool.execute({ command: 'a', timeoutMs: 250 }, ctx)
    expect(ctx.calls.execOpts[0]?.timeoutMs).toBe(250)
    await shellTool.execute({ command: 'b', timeoutMs: 86_400_000 }, ctx)
    expect(ctx.calls.execOpts[1]?.timeoutMs).toBe(1000)
  })

  it('falls back to the host limit for a timeout that is not a positive whole number', async () => {
    // The schema rejects each of these, but the clamp is the last thing between the model and the
    // host ceiling, so it has to hold without the schema in front of it. NaN is the dangerous one:
    // Math.min(NaN, ceiling) is NaN, which is no ceiling at all.
    const ctx = fakeToolContext({ timeoutMs: 1000 })
    for (const t of [Number.NaN, -1, 0, 1.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const before = ctx.calls.execOpts.length
      await shellTool.execute({ command: 'a', timeoutMs: t }, ctx)
      expect(ctx.calls.execOpts[before]?.timeoutMs, String(t)).toBe(1000)
    }
  })
})

// How long a foreground call may run: the preset default unless the caller asks, a caller may ask for
// more up to the call's limit, and what it asked for beyond that is capped. There is no background
// mode to fall back on, so this is how a long command gets its time.
describe('shell foreground time', () => {
  const asked = async (opts: Parameters<typeof fakeToolContext>[0], args: { timeoutMs?: number }) => {
    const ctx = fakeToolContext(opts)
    await shellTool.execute({ command: 'x', ...args }, ctx)
    return ctx.calls.execOpts[0]?.timeoutMs
  }
  it.each([
    [
      'uses the preset default when the caller asks for nothing',
      { timeoutMs: 598_000, defaultTimeoutMs: 100_000 },
      {},
      100_000,
    ],
    [
      'grants a request between the default and the limit as asked',
      { timeoutMs: 598_000, defaultTimeoutMs: 100_000 },
      { timeoutMs: 300_000 },
      300_000,
    ],
    [
      'caps a request above the limit at the limit',
      { timeoutMs: 598_000, defaultTimeoutMs: 100_000 },
      { timeoutMs: 86_400_000 },
      598_000,
    ],
    ['falls back to 120000 when the host states no default', { timeoutMs: 598_000 }, {}, 120_000],
    [
      'never gives a default longer than the limit',
      { timeoutMs: 30_000, defaultTimeoutMs: 120_000 },
      {},
      30_000,
    ],
    [
      'ignores a request that is not a positive whole number',
      { timeoutMs: 598_000, defaultTimeoutMs: 100_000 },
      { timeoutMs: 1.5 },
      100_000,
    ],
  ] as const)('%s', async (_name, opts, args, expected) => {
    expect(await asked(opts, args)).toBe(expected)
  })

  it('says in the timeout text that the request was capped, and only then', async () => {
    const exec = () => ({ code: -1, stdout: '', stderr: '', timedOut: true })
    const capped = fakeToolContext({ timeoutMs: 598_000, defaultTimeoutMs: 100_000, exec })
    expect(textOf(await shellTool.execute({ command: 'x', timeoutMs: 86_400_000 }, capped))).toContain(
      '[timed out after 598000ms (requested 86400000ms, capped): ',
    )
    const granted = fakeToolContext({ timeoutMs: 598_000, defaultTimeoutMs: 100_000, exec })
    expect(textOf(await shellTool.execute({ command: 'x', timeoutMs: 300_000 }, granted))).toContain(
      '[timed out after 300000ms: ',
    )
  })

  it('does not promise an extension beyond a deployment maximum in a number', () => {
    expect(shellTool.description).not.toMatch(/\d{4,}/)
    expect(shellTool.description).toMatch(/longer timeoutMs|timeoutMs.*up to/i)
  })
})

// The executor's own deadline is the first cause when it says so. The model is told what was captured,
// how long the limit was, that the processes were killed, and what it can do about it; there is no
// exit line, because the exit code of a killed command says nothing and the UI reads `[exit N]` last.
describe('shell timeout', () => {
  afterEach(() => vi.restoreAllMocks())
  const marker = (ms: number): string =>
    `[timed out after ${ms}ms: the command and the processes in its process group were killed; the output above is what was captured, and the command may have taken partial effect. Check the current state before retrying, and split the work into shorter steps or ask for a longer timeoutMs (capped by the deployment).]`

  it.each([
    ['the captured output, then the marker', { code: -1, stdout: 'part', stderr: '' }, 'part\n'],
    ['stderr before the marker', { code: -1, stdout: 'o', stderr: 'e' }, 'o\n[stderr]\ne\n'],
    ['no output at all, with guidance and the marker', { code: -1, stdout: '', stderr: '' }, ''],
    [
      'the marker even when the command trapped the kill and exited 0',
      { code: 0, stdout: 'x', stderr: '' },
      'x\n',
    ],
    [
      'a sandbox truncation note before the marker',
      { code: -1, stdout: 'x', stderr: '', truncated: true },
      'x\n[output truncated by sandbox]\n',
    ],
  ])('reports %s', async (_name, result, before) => {
    const ctx = fakeToolContext({
      sessionKey: `timeout-${_name}`,
      timeoutMs: 1000,
      exec: () => ({ ...result, timedOut: true }),
    })
    const r = await shellTool.execute({ command: 'sleep 9' }, ctx)
    expect(r.isError).toBe(true)
    expect(r.structured).toMatchObject({ timedOut: true, timed_out: true, exitCode: 124, exit_code: 124 })
    expect(r.structured).toEqual(r.details)
    expect(textOf(r).startsWith(before)).toBe(true)
    expect(textOf(r).endsWith(marker(1000))).toBe(true)
    expect(textOf(r)).toContain('do not rerun it unchanged')
    if (!result.stdout && !result.stderr) expect(textOf(r)).toContain('printed no output')
    expect(textOf(r)).not.toMatch(/\[exit /)
    expect(textOf(r)).not.toContain('background=true')
  })

  it('names the limit that was actually passed to the executor', async () => {
    const ctx = fakeToolContext({
      timeoutMs: 1000,
      exec: () => ({ code: -1, stdout: '', stderr: '', timedOut: true }),
    })
    const r = await shellTool.execute({ command: 'sleep 9', timeoutMs: 250 }, ctx)
    expect(textOf(r)).toContain('[timed out after 250ms:')
  })

  it('keeps the marker last when long output is cut by the guard', async () => {
    const ctx = fakeToolContext({
      timeoutMs: 1000,
      exec: () => ({ code: -1, stdout: 'z'.repeat(OUTPUT_LIMITS.maxBytes + 1), stderr: '', timedOut: true }),
    })
    const text = textOf(await shellTool.execute({ command: 'yes' }, ctx))
    expect(text).toContain('[truncated')
    expect(text.endsWith(marker(1000))).toBe(true)
  })

  it('does not call a command that finished on its own a timeout', async () => {
    const ctx = fakeToolContext({
      timeoutMs: 1000,
      exec: () => ({ code: 2, stdout: 'o', stderr: '', timedOut: false }),
    })
    const r = await shellTool.execute({ command: 'false' }, ctx)
    expect(textOf(r)).toContain('o\n')
    expect(textOf(r)).not.toContain('timed out')
    expect(textOf(r)).toMatch(/\[exit 2\]$/)
  })

  it('trusts an executor that says the deadline was not the cause, however long the call took', async () => {
    let now = 5000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const ctx = fakeToolContext({
      timeoutMs: 1000,
      exec: () => {
        now += 1000
        return { code: -1, stdout: 'o', stderr: '', timedOut: false }
      },
    })
    const result = await shellTool.execute({ command: 'x' }, ctx)
    expect(textOf(result)).toContain('o\n')
    expect(textOf(result)).not.toContain('timed out')
    expect(textOf(result)).toMatch(/\[exit unknown\]$/)
  })

  // An exec that never says (a third-party seam, an older host) still has the kernel's cut-off behind
  // it, so a killed-looking result that took the whole limit is read as the timeout it was.
  it.each([
    ['killed after the whole limit', -1, 1000, true],
    ['killed early by something else', -1, 10, false],
    ['a late ordinary failure', 2, 1000, false],
    ['a late success', 0, 1000, false],
  ])(
    'infers a timeout only when the field is absent and the result looks like one: %s',
    async (_name, code, took, expected) => {
      let now = 5000
      vi.spyOn(Date, 'now').mockImplementation(() => now)
      const ctx = fakeToolContext({
        timeoutMs: 1000,
        exec: () => {
          now += took
          return { code, stdout: 'o', stderr: '' }
        },
      })
      const r = await shellTool.execute({ command: 'x' }, ctx)
      expect(textOf(r).includes('[timed out after 1000ms:')).toBe(expected)
    },
  )
})

// A turn with a time limit (agh -p --timeout) stops a foreground command short of its deadline, so one
// long command cannot run past it while the model has no chance to wrap up. The result says so.
describe('shell near the turn deadline', () => {
  afterEach(() => vi.restoreAllMocks())
  const NOW = 1_000_000
  // A 10-minute limit with 100 s left: the margin is max(15 s, 5% of 10 min) = 30 s, so 70 s remain.
  const limit = { timeLimitMs: 600_000, deadlineAt: NOW + 100_000 }

  it('caps a foreground command at the time left less a margin, and says the deadline stopped it', async () => {
    let now = NOW
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const ctx = fakeToolContext({
      timeoutMs: 598_000,
      defaultTimeoutMs: 120_000,
      turnTimeLimit: limit,
      exec: (_argv, opts) => {
        now += opts.timeoutMs ?? 0
        return { code: -1, stdout: 'partial', stderr: '', timedOut: true }
      },
    })
    const r = await shellTool.execute({ command: 'make all', timeoutMs: 300_000 }, ctx)
    expect(ctx.calls.execOpts[0]?.timeoutMs).toBe(70_000)
    expect(r.isError).toBe(true)
    expect(r.details).toMatchObject({ code: 'SHELL_TURN_DEADLINE', timed_out: true })
    expect(r.structured).toEqual(r.details)
    expect(textOf(r)).toBe(
      "partial\n[stopped after 70000ms because this turn's time limit is nearly up: about 30s of the turn remains (deadline 00:18:20 UTC). The command and the processes in its process group were killed; the output above is what was captured, and the command may have taken partial effect. Use the time left for short steps: leave the work in its best checked state and end with a short summary.]",
    )
  })

  it.each([
    ['without a time limit', undefined, 120_000],
    ['with a deadline far enough away', { timeLimitMs: 3_600_000, deadlineAt: NOW + 3_000_000 }, 120_000],
    [
      'inside the margin, with a floor of one second',
      { timeLimitMs: 600_000, deadlineAt: NOW + 10_000 },
      1_000,
    ],
  ] as const)(
    'keeps its own timeout unless the deadline is nearer: %s',
    async (_name, turnTimeLimit, expected) => {
      vi.spyOn(Date, 'now').mockImplementation(() => NOW)
      const ctx = fakeToolContext({
        timeoutMs: 598_000,
        defaultTimeoutMs: 120_000,
        ...(turnTimeLimit ? { turnTimeLimit } : {}),
        exec: () => ({ code: -1, stdout: '', stderr: '', timedOut: true }),
      })
      const text = textOf(await shellTool.execute({ command: 'x' }, ctx))
      expect(ctx.calls.execOpts[0]?.timeoutMs).toBe(expected)
      // Only a cut the deadline made is reported as one.
      expect(text.includes('time limit is nearly up')).toBe(expected === 1_000)
      expect(text.includes('[timed out after')).toBe(expected !== 1_000)
    },
  )

  const jobsFor = (status: 'running' | 'exited') => {
    const jobs = new ShellJobs()
    const waits: number[] = []
    const view = { id: 'job-1', status, stdout: 'so far', stderr: '', code: status === 'exited' ? 0 : null }
    vi.spyOn(jobs, 'start').mockResolvedValue(view as never)
    vi.spyOn(jobs, 'startPersistent').mockResolvedValue(view as never)
    vi.spyOn(jobs, 'wait').mockImplementation(async (_ctx, _id, ms) => {
      waits.push(ms)
      return view as never
    })
    const kill = vi.spyOn(jobs, 'kill').mockResolvedValue(view as never)
    return { tool: createShellTool(jobs), jobs, view, waits, kill }
  }

  // The process keeps running, so the wait hands control back with half of the usable time left
  // rather than at the margin: the model can still act on what it sees.
  it("ends a session job's foreground wait with time to spare and lets the same process continue", async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => NOW)
    const { tool, waits, kill } = jobsFor('running')
    const ctx = fakeToolContext({ timeoutMs: 598_000, defaultTimeoutMs: 120_000, turnTimeLimit: limit })
    const r = await tool.execute({ command: 'make all', timeoutToBackground: true }, ctx)
    expect(waits).toEqual([35_000])
    expect(kill).not.toHaveBeenCalled()
    expect(textOf(r)).toBe(
      'so far\nbackground job job-1 started (foreground wait stopped after 35000ms (requested 120000ms) to leave time in this turn: about 1m40s of the turn remains (deadline 00:18:20 UTC); the same process continues); use job_output, job_list or job_kill. Use the time left for short steps: leave the work in its best checked state and end with a short summary.',
    )
  })

  it('never lets one foreground wait take the rest of a timed turn', async () => {
    // 900 s asked for with 125 s of an 840 s turn left (margin 42 s): half the usable time.
    vi.spyOn(Date, 'now').mockImplementation(() => NOW)
    const { tool, waits } = jobsFor('running')
    const ctx = fakeToolContext({
      timeoutMs: 1_800_000,
      turnTimeLimit: { timeLimitMs: 840_000, deadlineAt: NOW + 125_000 },
    })
    await tool.execute(
      { command: 'sqlite3 db < slow.sql', timeoutMs: 900_000, timeoutToBackground: true },
      ctx,
    )
    expect(waits).toEqual([41_500])
    // A wait that fits in half the usable time is left alone.
    await tool.execute({ command: 'make', timeoutMs: 30_000, timeoutToBackground: true }, ctx)
    expect(waits).toEqual([41_500, 30_000])
    // The five-minute bound is no exception: 500 s of a 30-minute turn left (margin 90 s) is 205 s.
    const later = fakeToolContext({
      timeoutMs: 1_800_000,
      turnTimeLimit: { timeLimitMs: 1_800_000, deadlineAt: NOW + 500_000 },
    })
    await tool.execute({ command: 'make world', timeoutMs: 600_000, timeoutToBackground: true }, later)
    expect(waits).toEqual([41_500, 30_000, 205_000])
  })

  // compile-compcert: a 600 s apt-get held the turn for ten minutes because half of a 40-minute turn
  // was still more than it asked for. A wait whose process continues now ends at a fixed bound,
  // with or without a turn limit, and the command goes on as the job the result names.
  it.each([
    ['without a time limit', undefined],
    ['with most of a long turn left', { timeLimitMs: 2_400_000, deadlineAt: NOW + 2_320_000 }],
  ] as const)(
    'ends a foreground wait at %s after five minutes and lets the job continue',
    async (_n, turnTimeLimit) => {
      vi.spyOn(Date, 'now').mockImplementation(() => NOW)
      const { tool, waits, kill } = jobsFor('running')
      const ctx = fakeToolContext({ timeoutMs: 1_800_000, ...(turnTimeLimit ? { turnTimeLimit } : {}) })
      const r = await tool.execute(
        { command: 'apt-get install -y coq', timeoutMs: 600_000, timeoutToBackground: true },
        ctx,
      )
      expect(waits).toEqual([300_000])
      expect(kill).not.toHaveBeenCalled()
      expect(r.details).toMatchObject({ jobId: 'job-1', status: 'running' })
      expect(textOf(r)).toBe(
        'so far\nbackground job job-1 started (foreground wait stopped at 300000ms, the most one call waits (requested 600000ms); the same process continues); use job_output, job_list or job_kill',
      )
      // A command that must not outlive its timeout keeps the time it asked for.
      await tool.execute({ command: 'make check', timeoutMs: 600_000, timeoutToBackground: false }, ctx)
      expect(waits).toEqual([300_000, 600_000])
    },
  )

  it('names only the job tools this request offers in full', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => NOW)
    const { tool } = jobsFor('running')
    const ctx = fakeToolContext({ timeoutMs: 1_800_000 })
    const offer = (offered: string[]) =>
      Object.assign(ctx.tools, {
        availability: (name: string) => ({
          status: offered.includes(name) ? ('offered' as const) : ('deferred' as const),
          message: '',
        }),
      })
    offer(['job_output'])
    const one = textOf(
      await tool.execute({ command: 'make', timeoutMs: 600_000, timeoutToBackground: true }, ctx),
    )
    expect(one).toMatch(/; use job_output with jobId job-1$/)
    expect(one).not.toMatch(/job_list|job_kill/)
    // job_list takes no arguments, so it is never told the job id.
    const hint = async (offered: string[]) => {
      offer(offered)
      const args = { command: 'make', timeoutMs: 600_000, timeoutToBackground: true }
      return /the same process continues\); (.*)$/.exec(textOf(await tool.execute(args, ctx)))?.[1]
    }
    expect(await hint(['job_output', 'job_list', 'job_kill'])).toBe(
      'use job_output or job_kill with jobId job-1',
    )
    expect(await hint(['job_list', 'job_kill'])).toBe('use job_kill with jobId job-1')
    expect(await hint(['job_list'])).toBe('use job_list to check on it')
    offer(['tool_describe'])
    const none = textOf(
      await tool.execute({ command: 'make', timeoutMs: 600_000, timeoutToBackground: true }, ctx),
    )
    expect(none).toMatch(/; to check on it, load job_output with tool_describe$/)
    expect(none).not.toMatch(/job_list|job_kill/)
    Object.assign(ctx.tools, {
      availability: (name: string) => ({ status: name === 'tool_describe' ? 'offered' : 'unavailable' }),
    })
    const unavailable = await tool.execute({ command: 'make', background: true }, ctx)
    expect(textOf(unavailable)).not.toMatch(/job_output|tool_describe/)
  })

  it('kills a session job at the cap when it may not continue in the background', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => NOW)
    const { tool, kill } = jobsFor('running')
    const ctx = fakeToolContext({ timeoutMs: 598_000, turnTimeLimit: limit })
    const r = await tool.execute({ command: 'make all', timeoutToBackground: false }, ctx)
    expect(kill).toHaveBeenCalledOnce()
    expect(r.details).toMatchObject({ code: 'SHELL_TURN_DEADLINE', timed_out: true })
    expect(r.structured).toEqual(r.details)
    expect(textOf(r)).toContain(
      "[stopped after 70000ms because this turn's time limit is nearly up: about 1m40s",
    )
    expect(textOf(r)).toContain('job job-1 and its process group were killed')
  })

  it('does not wait on, or cap, a background job', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => NOW)
    const { tool, waits } = jobsFor('running')
    const ctx = fakeToolContext({ timeoutMs: 598_000, turnTimeLimit: limit })
    const r = await tool.execute({ command: 'serve', background: true }, ctx)
    expect(waits).toEqual([])
    expect(textOf(r)).toBe('so far\nbackground job job-1 started; use job_output, job_list or job_kill')
  })

  // The job goes on after a job_output wait exactly as it does after a shell wait, so a timed turn ends
  // both alike, with half of the usable time still left: one five-minute wait cannot spend the time the
  // model needs to wrap up.
  it("keeps a job_output wait inside the turn's time as a shell wait, and leaves the job running", async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => NOW)
    const { tool, jobs, view, waits } = jobsFor('running')
    vi.spyOn(jobs, 'syncChildren').mockResolvedValue(undefined as never)
    vi.spyOn(jobs, 'output').mockReturnValue({ ...view, startedAt: NOW, cursor: 'c', gap: false } as never)
    const output = createJobTools(jobs).find((t) => t.name === 'job_output')
    const near = { timeLimitMs: 600_000, deadlineAt: NOW + 40_000 }
    await output?.execute({ jobId: 'job-1', waitMs: 60_000 }, fakeToolContext({ turnTimeLimit: near }))
    await output?.execute({ jobId: 'job-1', waitMs: 60_000 }, fakeToolContext())
    // Half of 40 s left less the 30 s margin; without a time limit the asked wait stands.
    expect(waits).toEqual([5_000, 60_000])
    // 6 minutes of a 30-minute turn left (margin 90 s): a shell wait and a job_output wait both end at 135 s.
    const later = fakeToolContext({
      timeoutMs: 1_800_000,
      turnTimeLimit: { timeLimitMs: 1_800_000, deadlineAt: NOW + 360_000 },
    })
    await tool.execute({ command: 'make world', timeoutMs: 600_000, timeoutToBackground: true }, later)
    await output?.execute({ jobId: 'job-1', waitMs: 300_000 }, later)
    expect(waits).toEqual([5_000, 60_000, 135_000, 135_000])
  })
})

// `pkill -f` matches the command line of the shell that runs it, which holds the pattern, so the
// command killed itself and came back as a bare `exit -1` (three tasks in one benchmark run).
describe('shell ended by a signal', () => {
  const ended = (command: string, signal: string | undefined, status: 'failed' | 'killed' = 'failed') => {
    const jobs = new ShellJobs()
    const view = {
      id: 'job-1',
      status,
      stdout: 'before\n',
      stderr: '',
      code: -1,
      ...(signal ? { signal } : {}),
    }
    vi.spyOn(jobs, 'start').mockResolvedValue({ ...view, status: 'running', code: null } as never)
    vi.spyOn(jobs, 'startPersistent').mockResolvedValue({ ...view, status: 'running', code: null } as never)
    vi.spyOn(jobs, 'wait').mockResolvedValue(view as never)
    return createShellTool(jobs).execute({ command }, fakeToolContext())
  }

  it('reports the signal without attributing a process-name match to the supervising interpreter', async () => {
    const r = await ended('pkill -f "http.server 8080"; python3 -m http.server 8080 &', 'SIGTERM')
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain("[the command's shell was ended by SIGTERM, which AGH did not send.]")
    expect(textOf(r)).toMatch(/\[exit 143\]$/)
  })

  it('names the signal without guessing a cause when the command sent none', async () => {
    const text = textOf(await ended('make -j8', 'SIGKILL'))
    expect(text).toContain("[the command's shell was ended by SIGKILL, which AGH did not send.]")
    expect(text).not.toContain('pkill')
  })

  it('adds nothing when the shell exited on its own or the job was stopped on request', async () => {
    expect(textOf(await ended('pkill -f x', undefined))).not.toContain('ended by')
    expect(textOf(await ended('pkill -f x', 'SIGKILL', 'killed'))).not.toContain('ended by')
  })
})

describe('shell when apt has no package lists', () => {
  const NOTE =
    '[apt found no such package; a fresh container often has no package lists yet. Run `apt-get update`, then retry the install.]'
  const viaJob = (stdout: string, stderr: string, code: number) => {
    const jobs = new ShellJobs()
    const view = { id: 'job-1', status: code === 0 ? 'completed' : 'failed', stdout, stderr, code }
    vi.spyOn(jobs, 'start').mockResolvedValue({ ...view, status: 'running', code: null } as never)
    vi.spyOn(jobs, 'startPersistent').mockResolvedValue({ ...view, status: 'running', code: null } as never)
    vi.spyOn(jobs, 'wait').mockResolvedValue(view as never)
    return createShellTool(jobs).execute({ command: 'apt-get install -y foo' }, fakeToolContext())
  }
  const viaExec = (stdout: string, stderr: string, code: number) =>
    shellTool.execute(
      { command: 'apt-get install -y foo' },
      fakeToolContext({ exec: () => ({ code, stdout, stderr }) }),
    )

  it.each([
    ['jobs', viaJob],
    ['exec', viaExec],
  ] as const)('retains stderr evidence after a large stdout through %s', async (_name, run) => {
    const result = await run(
      'o'.repeat(150_000),
      'first-diagnostic\n' + 'e'.repeat(60_000) + '\nlast-diagnostic',
      1,
    )
    expect(textOf(result)).toContain('[stderr]')
    expect(textOf(result)).toContain('first-diagnostic')
    expect(textOf(result)).toContain('last-diagnostic')
    expect(result.structured).toMatchObject({
      exit_code: 1,
      timed_out: false,
      truncated: true,
      stderr: expect.stringContaining('first-diagnostic'),
    })
  })

  it.each([
    ['a session job', viaJob],
    ['the foreground executor', viaExec],
  ] as const)('through %s, says to refresh the package lists and retry', async (_path, run) => {
    const failed = await run('Reading package lists...\n', 'E: Unable to locate package foo\n', 100)
    expect(failed.isError).toBe(true)
    const text = textOf(failed)
    // After apt's own line, before the exit line the UI reads.
    expect(text.indexOf(NOTE)).toBeGreaterThan(text.indexOf('E: Unable to locate package foo'))
    expect(text).toMatch(/\[exit 100\]$/)
    // The line is matched where apt prints it, whichever stream carried it.
    expect(textOf(await run('E: Unable to locate package foo\n', '', 100))).toContain(NOTE)
  })

  it.each([
    ['a session job', viaJob],
    ['the foreground executor', viaExec],
  ] as const)('through %s, adds nothing to other output', async (_path, run) => {
    expect(textOf(await run('Setting up foo (1.0) ...\n', '', 0))).not.toContain('apt found')
    expect(textOf(await run('', 'E: Could not get lock /var/lib/dpkg/lock\n', 100))).not.toContain(
      'apt found',
    )
    // Quoted inside a line, the words are not apt's own error line.
    expect(textOf(await run('grep: "E: Unable to locate package foo" not found\n', '', 1))).not.toContain(
      'apt found',
    )
  })
})

describe('shell without a job registry', () => {
  it('fails clearly without pretending a generic artifact job executed the command', async () => {
    const ctx = fakeToolContext()
    const result = await shellTool.execute({ command: 'sleep 100', background: true }, ctx)
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('background execution is unavailable')
    expect(ctx.calls.exec).toHaveLength(0)
    expect(ctx.calls.jobs).toHaveLength(0)
  })
})

it.each([
  '$c = Get-Content -Raw -Encoding utf8 (session-file://3/1; $null) 2>$null; exit 1',
  "Get-Content -LiteralPath 'session-file://3/1'",
])('directs a PowerShell attachment read to the session read tool: %s', async (command) => {
  const base = fakeToolContext({ exec: () => ({ code: 1, stdout: '', stderr: 'PowerShell error' }) })
  const ctx = { ...base, platform: { ...base.platform, shell: 'powershell' as const } }
  const result = await shellTool.execute({ command }, ctx)
  expect(result.isError).toBe(true)
  expect(textOf(result)).toContain('Use read with path "session-file://3/1"')
  expect(textOf(result)).toContain('save_to')
  expect(base.calls.exec).toEqual([])
})

it.each([
  "Get-Content -LiteralPath 'proofread.txt' -Encoding utf8",
  "Get-Content -LiteralPath 'proofread.txt' | Select-String 'session-file://3/1'",
  "Write-Output 'session-file://3/1'",
])('passes ordinary PowerShell commands through unchanged: %s', async (command) => {
  const base = fakeToolContext({ exec: () => ({ code: 0, stdout: 'ok', stderr: '' }) })
  const ctx = { ...base, platform: { ...base.platform, shell: 'powershell' as const } }
  expect(textOf(await shellTool.execute({ command }, ctx))).toContain('[exit 0]')
  expect(base.calls.exec).toEqual([[SHELL_SENTINEL, command]])
})

it('reports measured descendant cleanup and PowerShell wrapper guidance, without claiming a timeout cause', async () => {
  const original = fakeToolContext({ sessionKey: 'shell-guidance' })
  const ctx = { ...original, platform: { ...original.platform, shell: 'powershell' as const } }
  ctx.exec = async () => ({ code: 0, stdout: 'ready', stderr: '', truncated: false, stoppedProcesses: 2 })
  const result = textOf(await shellTool.execute({ command: 'pwsh -Command echo ready' }, ctx))
  expect(result).toContain('stopped 2 descendant')
  expect(result).toContain('omit the extra')
  expect(result).toMatch(/\[exit 0\]$/)
  ctx.exec = async () => ({ code: -1, stdout: '', stderr: '', truncated: false, timedOut: true })
  for (let i = 1; i <= 2; i++) {
    const timeout = textOf(await shellTool.execute({ command: 'slow' }, ctx))
    expect(timeout).toContain('printed no output')
    expect(timeout).toContain('do not rerun it unchanged')
    if (i === 2) expect(timeout).toContain('timed out 2 times')
  }
})

describe('shell when a sandboxed command reports a permission error', () => {
  const NOTE = 'may have blocked a path outside the folders this session may read or write'
  type Level = 'full' | 'partial' | 'none'
  const sandboxed = (base: ReturnType<typeof fakeToolContext>, level: Level = 'full') => ({
    ...base,
    sandbox: {
      ...base.sandbox,
      enforcement: () => ({ level, scope: level === 'none' ? [] : ['file' as const] }),
    },
  })
  const viaJob = (stdout: string, stderr: string, code: number, level?: Level) => {
    const jobs = new ShellJobs()
    const view = { id: 'job-1', status: code === 0 ? 'completed' : 'failed', stdout, stderr, code }
    vi.spyOn(jobs, 'start').mockResolvedValue({ ...view, status: 'running', code: null } as never)
    vi.spyOn(jobs, 'startPersistent').mockResolvedValue({ ...view, status: 'running', code: null } as never)
    vi.spyOn(jobs, 'wait').mockResolvedValue(view as never)
    return createShellTool(jobs).execute({ command: 'touch ~/x' }, sandboxed(fakeToolContext(), level))
  }
  const viaExec = (stdout: string, stderr: string, code: number, level?: Level) =>
    shellTool.execute(
      { command: 'touch ~/x' },
      sandboxed(fakeToolContext({ exec: () => ({ code, stdout, stderr }) }), level),
    )

  it.each([
    ['a session job', viaJob],
    ['the foreground executor', viaExec],
  ] as const)('through %s, says the sandbox may have blocked it', async (_path, run) => {
    for (const line of [
      'touch: /etc/agh-test: Operation not permitted',
      'bash: /etc/hosts: Permission denied',
      "touch: cannot touch '/usr/x': Read-only file system",
    ]) {
      const text = textOf(await run('', `${line}\n`, 1))
      expect(text).toContain(NOTE)
      expect(text.indexOf(NOTE)).toBeGreaterThan(text.indexOf(line))
      expect(text).toMatch(/\[exit 1\]$/)
    }
  })

  it.each([
    ['a session job', viaJob],
    ['the foreground executor', viaExec],
  ] as const)(
    'through %s, adds nothing unsandboxed, on success, or without the error',
    async (_path, run) => {
      expect(textOf(await run('', 'touch: x: Operation not permitted\n', 1, 'none'))).not.toContain(NOTE)
      // full-access without a working OS backend still reports partial file scope; nothing confines it.
      expect(textOf(await run('', 'touch: x: Operation not permitted\n', 1, 'partial'))).not.toContain(NOTE)
      expect(textOf(await run('Permission denied is a phrase\n', '', 0))).not.toContain(NOTE)
      expect(textOf(await run('', 'make: *** [all] Error 2\n', 2))).not.toContain(NOTE)
      // ssh and login refusals say "Permission denied" too, about credentials, not files.
      expect(textOf(await run('', 'git@github.com: Permission denied (publickey).\n', 128))).not.toContain(
        NOTE,
      )
      expect(textOf(await run('', 'Permission denied, please try again.\n', 255))).not.toContain(NOTE)
    },
  )

  it('asks for access only when someone can be asked', async () => {
    const line = 'bash: /etc/hosts: Permission denied\n'
    const unattended = textOf(await viaExec('', line, 1))
    expect(unattended).toContain('report that the sandbox blocks it')
    expect(unattended).not.toContain('ask the user')
    const base = sandboxed(fakeToolContext({ exec: () => ({ code: 1, stdout: '', stderr: line }) }))
    const attended = {
      ...base,
      tools: {
        ...base.tools,
        availability: (name: string) =>
          name === 'ask_user_question'
            ? { status: 'offered' as const, message: 'offered' }
            : { status: 'unavailable' as const, message: 'no' },
      },
    }
    expect(textOf(await shellTool.execute({ command: 'touch ~/x' }, attended))).toContain(
      'ask the user to allow access to it',
    )
  })
})
