import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel, ScriptedProvider } from '@agnes/ai/testkit'
import { sandboxImplementation, sandboxWorkspaceProbe } from '@agnes/base'
import { createWin32Platform } from '@agnes/host-infrastructure/adapters/platform'
import { createSandboxSeam } from '@agnes/host-infrastructure/sandbox-seam'
import type { InferenceEvent, ToolCall } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { createTestHost } from '../../testkit/index.js'

const call = (name: string, args: ToolCall['args']): InferenceEvent[] => [
  { type: 'toolcall_end', call: { toolUseId: '', name, args, ordinal: 0 }, via: 'native' },
  { type: 'done', reason: 'toolUse' },
]
const say = (delta: string): InferenceEvent[] => [
  { type: 'text_delta', delta },
  { type: 'done', reason: 'stop' },
]

it.runIf(process.platform === 'win32')(
  'keeps Windows jobs and persistent state beyond real Core tool completion',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-windows-core-jobs-'))
    const provider = new ScriptedProvider({
      models: [fakeModel({ route: 'gw', id: 'm1' })],
      scripts: [
        call('shell', {
          command: 'Start-Sleep -Milliseconds 500; Set-Content -LiteralPath ready.txt -Value survived',
          background: true,
        }),
        say('background'),
        call('shell', { command: "$kept = '中文变量'; [Console]::Write('first')", persistent: true }),
        say('first'),
        call('shell', { command: '[Console]::Write($kept)', persistent: true }),
        say('second'),
        call('shell', {
          // Gate the write on the test so the foreground wait must expire before it can finish.
          // Use .NET methods directly to avoid first-use cmdlet module loading in Windows PowerShell.
          command: [
            '$directory = $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.Path',
            "$release = [IO.Path]::Combine($directory, 'release-timeout.txt')",
            '$deadline = [DateTime]::UtcNow.AddSeconds(60)',
            'while (![IO.File]::Exists($release) -and [DateTime]::UtcNow -lt $deadline) { [Threading.Thread]::Sleep(100) }',
            'if (![IO.File]::Exists($release)) { exit 1 }',
            "[IO.File]::WriteAllText([IO.Path]::Combine($directory, 'timeout.txt'), 'survived')",
          ].join('\n'),
          timeoutMs: 20,
          timeoutToBackground: true,
        }),
        say('timeout'),
      ],
      onExhausted: 'error',
    })
    const { host } = await createTestHost({
      dataDir: root,
      provider,
      disableSessionTitle: true,
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
      platform: createWin32Platform(),
      sandboxSeam: createSandboxSeam(),
      packages: { '@agnes/base': { sandboxImplementation, sandboxWorkspaceProbe } },
      env: { ...process.env, AGNES_POWERSHELL: '5.1' },
      presets: {
        standard: {
          name: 'standard',
          extends: 'base',
          disclosure: 'standard',
          sandbox: { level: 'L0', required: false, on_unavailable: 'allow' },
        },
      },
    })
    try {
      const session = await host.createSession({ cwd: root })
      for (const text of ['background', 'first', 'second', 'timeout']) {
        await session.enqueue('next-turn', {
          content: [{ type: 'text', text }],
          actor: session.d.actor,
          kind: 'prompt',
        })
        expect(await session.run({ until: 'turn-end', signal: new AbortController().signal })).toMatchObject({
          reason: 'completed',
        })
      }
      const results = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
      expect(JSON.stringify(results)).toContain('中文变量')
      expect(results).toHaveLength(4)
      expect(results.at(-1)?.data).toMatchObject({
        structured: { status: 'running', jobId: expect.any(String) },
      })
      const timeoutResult = results.at(-1)?.data as { isError?: boolean } | undefined
      expect(Boolean(timeoutResult?.isError)).toBe(false)
      expect(existsSync(join(root, 'timeout.txt'))).toBe(false)
      writeFileSync(join(root, 'release-timeout.txt'), '')
      for (const name of ['ready.txt', 'timeout.txt']) {
        const path = join(root, name)
        await expect
          .poll(() => (existsSync(path) ? readFileSync(path, 'utf8') : undefined), { timeout: 30_000 })
          .toContain('survived')
      }
      await session.close()
    } finally {
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  90000,
)

it.skipIf(process.platform === 'win32')(
  'shares official shell jobs across turns and kills them on session close',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-default-jobs-'))
    await mkdir(join(root, 'jobwork'))
    const provider = new ScriptedProvider({
      models: [fakeModel({ route: 'gw', id: 'm1' })],
      scripts: [
        call('shell', { command: 'echo $$ > job.pid; sleep 30', background: true, cwd: 'jobwork' }),
        say('Started.'),
        call('job_list', {}),
        say('Listed.'),
      ],
      onExhausted: 'error',
    })
    const { host } = await createTestHost({
      dataDir: root,
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
      provider,
      disableSessionTitle: true,
      sandboxSeam: createSandboxSeam(),
      serviceAuthority: {
        resolve: async () => ({
          source: 'web',
          subjectCredential: 'synthetic',
          grants: ['jobs.read', 'jobs.control'].map((name) => ({
            extension: 'agnes/jobs-web',
            name,
            range: '^0.1.0',
          })),
        }),
      },
      presets: {
        standard: {
          name: 'standard',
          extends: 'base',
          disclosure: 'standard',
          sandbox: { level: 'L0', required: false, on_unavailable: 'allow' },
        },
      },
    })
    try {
      const session = await host.createSession({ cwd: root })
      const run = async (text: string) => {
        await session.enqueue('next-turn', {
          content: [{ type: 'text', text }],
          actor: session.d.actor,
          kind: 'prompt',
        })
        return session.run({ until: 'turn-end', signal: new AbortController().signal })
      }
      expect(await run('Start job')).toMatchObject({ reason: 'completed' })
      await expect.poll(() => readFileSync(join(root, 'jobwork', 'job.pid'), 'utf8')).toMatch(/^\d+\n$/)
      const pid = Number(readFileSync(join(root, 'jobwork', 'job.pid'), 'utf8'))
      expect(await run('List jobs')).toMatchObject({ reason: 'completed' })
      const results = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
      expect(JSON.stringify(results.at(-1)?.data)).toContain('running')
      expect(JSON.stringify(results.at(-1)?.data)).toContain('echo $$')
      const readJobs = (jobId?: string) =>
        host.callService(
          {
            sessionId: session.key,
            extension: 'agnes/jobs-web',
            service: 'jobs.read',
            input: jobId ? { jobId } : {},
          },
          'synthetic',
        )
      expect(JSON.stringify(await readJobs())).toContain('echo $$')
      const control = (input: import('@agnes/protocol').ExtensionCallParams['input'], commandId: string) =>
        host.callService(
          { sessionId: session.key, extension: 'agnes/jobs-web', service: 'jobs.control', commandId, input },
          'synthetic',
          undefined,
          { commandId },
        )
      const opened = await control({ operation: 'open', shell: 'bash' }, 'terminal-open')
      const terminalId = (opened.output as { id: string }).id
      await control(
        { operation: 'send', jobId: terminalId, text: 'test -t 0 && printf "service-%s\\n" tty\r' },
        'terminal-input',
      )
      await expect.poll(async () => JSON.stringify(await readJobs(terminalId))).toContain('service-tty')
      await control({ operation: 'kill', jobId: terminalId }, 'terminal-close')
      expect(JSON.stringify(await readJobs(terminalId))).toContain('killed')
      // A one-shot `run` goes through the same authorization and sandbox as `open`.
      const ran = await control({ operation: 'run', command: 'echo run-$((6*7))' }, 'run-once')
      const runId = (ran.output as { id: string }).id
      expect(ran.output).toMatchObject({ owner: 'human', kind: 'shell' })
      await expect
        .poll(async () => {
          const reply = await readJobs(runId)
          const output = reply.output as { job: { status: string } }
          return { status: output.job.status, hasOutput: JSON.stringify(reply).includes('run-42') }
        })
        .toEqual({ status: 'completed', hasOutput: true })
      const finished = (await readJobs(runId)).output as {
        job: { status: string; code: number }
        completions: { id: string }[]
      }
      expect(finished.job).toMatchObject({ status: 'completed', code: 0 })
      expect(finished.completions.map((job) => job.id)).not.toContain(runId)
      await session.close()
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

// Three extensions stop a session's jobs when it closes, and the Host wraps each process it hands
// out, so only a real session shows whether a job the model was told about is let go of.
// With `keepJobsOnClose` the same holds for every job, also of a turn a limit ended before it listed any.
it.skipIf(process.platform === 'win32').each([
  ['lets a job an unattended turn left running outlive the session', false],
  ['lets every job outlive a Host asked to leave its jobs running', true],
] as const)('%s', async (_name, keepJobsOnClose) => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-kept-jobs-'))
  const provider = new ScriptedProvider({
    models: [fakeModel({ route: 'gw', id: 'm1' })],
    scripts: [
      call('shell', { command: 'echo $$ > kept.pid; sleep 60', background: true }),
      ...(keepJobsOnClose ? [] : [say('Serving.'), say('Still serving.')]),
      call('shell', { command: 'echo $$ > attended.pid; sleep 60', background: true }),
      say('Started another.'),
    ],
    onExhausted: 'error',
  })
  const { host } = await createTestHost({
    dataDir: root,
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
    provider,
    disableSessionTitle: true,
    keepJobsOnClose,
    sandboxSeam: createSandboxSeam(),
    presets: {
      standard: {
        name: 'standard',
        extends: 'base',
        disclosure: 'standard',
        sandbox: { level: 'L0', required: false, on_unavailable: 'allow' },
      },
    },
  })
  const pid = (name: string) => Number(readFileSync(join(root, name), 'utf8'))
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
    const session = await host.createSession({ cwd: root })
    const run = async (text: string, unattended: boolean) => {
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text }],
        actor: unattended
          ? { ...session.d.actor, attrs: { ...session.d.actor.attrs, interaction: 'unattended' } }
          : session.d.actor,
        kind: 'prompt',
        ...(unattended && keepJobsOnClose ? { maxSteps: 1 } : {}),
      })
      return session.run({ until: 'turn-end', signal: new AbortController().signal })
    }
    for (const [name, unattended] of [
      ['kept.pid', true],
      ['attended.pid', false],
    ] as const) {
      const reason = unattended && keepJobsOnClose ? 'max_steps' : 'completed'
      expect(await run('Serve it', unattended)).toMatchObject({ reason })
      await expect.poll(() => existsSync(join(root, name)) && pid(name)).toBeGreaterThan(0)
      pids.push(pid(name))
    }
    const events = JSON.stringify(await session.scan({ toSeq: session.lastSeq }))
    expect(events.includes('nobody will stop it after your answer')).toBe(!keepJobsOnClose)
    await session.close()
    await host.close()
    await expect.poll(() => alive(pids[1]!)).toBe(keepJobsOnClose)
    expect(alive(pids[0]!)).toBe(true)
  } finally {
    for (const value of pids)
      try {
        process.kill(-value, 'SIGKILL')
      } catch {
        /* already gone */
      }
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})
