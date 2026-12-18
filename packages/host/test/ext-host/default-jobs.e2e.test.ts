import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel, ScriptedProvider } from '@agnes/ai/testkit'
import { presets as basePresets, sandboxImplementation, sandboxWorkspaceProbe } from '@agnes/base'
import { operations, presets, runtimes } from '@agnes/code'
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
      await expect.poll(async () => JSON.stringify(await readJobs(runId))).toContain('run-42')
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

it.skipIf(process.platform === 'win32')(
  'standard can inspect and stop the same shell job after the foreground wait ends',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-coding-jobs-'))
    let jobId = ''
    const provider = new ScriptedProvider({
      scripts: [
        call('shell', {
          command: 'echo ready-$((6*7)); echo $$ > running.pid; exec sleep 30',
          timeoutMs: 20,
          timeoutToBackground: true,
        }),
        say('Started.'),
        call('job_list', {}),
        () => call('job_output', { jobId, waitMs: 100 }),
        () => call('job_kill', { jobId }),
        call('job_list', {}),
        say('Stopped.'),
      ],
      onExhausted: 'error',
    })
    const { host } = await createTestHost({
      dataDir: root,
      provider,
      disableSessionTitle: true,
      allowed: ['standard'],
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
      packages: {
        '@agnes/base': { presets: basePresets },
        '@agnes/code': { presets, runtimes, operations },
      },
      sandboxSeam: createSandboxSeam(),
    })
    try {
      const session = await host.createSession({
        cwd: root,
        preset: 'standard',
        permission: 'full-access',
      })
      const run = async (text: string) => {
        await session.enqueue('next-turn', {
          content: [{ type: 'text', text }],
          actor: session.d.actor,
          kind: 'prompt',
        })
        const result = await session.run({ until: 'turn-end', signal: new AbortController().signal })
        expect(result.reason).toBe('completed')
        return (await session.scan({ type: 'tool/result', toSeq: session.lastSeq })).map((row) => row.data)
      }
      const [started] = await run('Start a long command.')
      expect(started).toMatchObject({ structured: { status: 'running', jobId: expect.any(String) } })
      jobId = (started as { structured: { jobId: string } }).structured.jobId
      await expect.poll(() => readFileSync(join(root, 'running.pid'), 'utf8')).toMatch(/^\d+\n$/)
      const pid = Number(readFileSync(join(root, 'running.pid'), 'utf8'))
      const [, listed, output, killed, final] = await run('Check its output and stop it.')
      const running = { jobId, status: 'running', workerAlive: true }
      const stopped = { jobId, status: 'killed', workerAlive: false }
      expect(listed).toMatchObject({ structured: { jobs: [running] } })
      expect(output).toMatchObject({ structured: running })
      expect(JSON.stringify(output)).toContain('ready-42')
      expect(killed).toMatchObject({ structured: stopped })
      expect(final).toMatchObject({ structured: { jobs: [stopped] } })
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it.skipIf(process.platform === 'win32')(
  'assembled minimal-code host keeps a listed unattended service alive across session and host close',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-kept-host-'))
    const provider = new ScriptedProvider({
      scripts: [
        call('shell', {
          command: 'nohup sleep 300 >/dev/null 2>&1 & echo $! > kept.pid',
        }),
        say('Service started.'),
        say('Leaving the required service running.'),
      ],
      onExhausted: 'error',
    })
    const { host } = await createTestHost({
      dataDir: root,
      provider,
      disableSessionTitle: true,
      allowed: ['standard', 'minimal-code'],
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
      packages: {
        '@agnes/base': { presets: basePresets },
        '@agnes/code': { presets, runtimes, operations },
      },
      sandboxSeam: createSandboxSeam(),
    })
    let pid = 0
    try {
      const session = await host.createSession({
        cwd: root,
        preset: 'minimal-code',
        permission: 'full-access',
      })
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: 'Start the service and leave it running.' }],
        actor: { ...session.d.actor, attrs: { ...session.d.actor.attrs, interaction: 'unattended' } },
        kind: 'prompt',
      })
      const result = await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(result.reason).toBe('completed')
      const stopRequest = JSON.stringify(provider.calls.at(-1)?.messages ?? [])
      expect(stopRequest).toContain('Keep required services running.')
      expect(stopRequest).not.toContain('job_kill')
      await expect.poll(() => readFileSync(join(root, 'kept.pid'), 'utf8')).toMatch(/^\d+\n$/)
      pid = Number(readFileSync(join(root, 'kept.pid'), 'utf8'))
      // Parallel shutdown hooks across tools-core, jobs, and jobs-web must release the kept service, not kill it.
      await session.close()
      await host.close()
      expect(() => process.kill(pid, 0)).not.toThrow()
    } finally {
      if (pid > 0)
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          /* already exited */
        }
      await host.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
)
