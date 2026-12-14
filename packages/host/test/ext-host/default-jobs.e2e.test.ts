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
  'keeps Windows background tasks beyond real Core tool completion',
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
          timeout: 1,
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
      for (const text of ['background', 'timeout']) {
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
      expect(results).toHaveLength(2)
      expect(JSON.stringify(results.at(-1)?.data)).toContain('now background task t2')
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
  'runs the shell and background tasks through a real session, and ends tasks on stop and on close',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-default-jobs-'))
    await mkdir(join(root, 'jobwork'))
    const provider = new ScriptedProvider({
      models: [fakeModel({ route: 'gw', id: 'm1' })],
      scripts: [
        // bash-only syntax, both streams in the order written, and a failing status.
        call('shell', { command: 'a=(x y); echo "${a[1]}"; echo oops >&2; echo [[ok]]; exit 3' }),
        // More output than a result may carry: cut in the middle, all of it in a file.
        call('shell', { command: 'seq 1 30000' }),
        // The file is named in the result, and the read tool opens it.
        (request) =>
          call('read', {
            path: JSON.parse(
              `"${/full output: ([^\]]+)\]/.exec(JSON.stringify(request))![1]!.replaceAll('\\\\', '\\')}"`,
            ),
            offset: 15000,
            limit: 2,
          }),
        say('Ran.'),
        call('shell', { command: 'echo quick-task-output', background: true }),
        call('shell', { command: 'cd jobwork && echo $$ > job.pid; sleep 30', background: true }),
        say('Started.'),
        call('stop', { id: 't2' }),
        call('shell', { command: 'echo $$ > left.pid; sleep 30', background: true }),
        say('Stopped.'),
      ],
      onExhausted: 'error',
    })
    const { host } = await createTestHost({
      dataDir: root,
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
      provider,
      disableSessionTitle: true,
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
      const results = async () =>
        (await session.scan({ type: 'tool/result', toSeq: session.lastSeq })).map((entry) =>
          JSON.stringify((entry.data as { content?: unknown }).content),
        )
      const pidIn = async (path: string) => {
        await expect.poll(() => existsSync(path) && readFileSync(path, 'utf8')).toMatch(/^\d+\n$/)
        return Number(readFileSync(path, 'utf8'))
      }

      expect(await run('Run')).toMatchObject({ reason: 'completed' })
      const [failed, long, reread] = await results()
      expect(failed).toMatch(/y\\noops\\n\[\[ok\]\]\\n\[exit 3 in [\d.]+s\]/)
      const saved = /\[([\d,]+) bytes omitted; full output: ([^\]]+)\]/.exec(long!)
      expect(saved).not.toBeNull()
      expect(long).toMatch(/^\[\{"type":"text","text":"1\\n2\\n/)
      expect(long).toMatch(/\\n30000\\n\[exit 0 in [\d.]+s\]/)
      expect(readFileSync(JSON.parse(`"${saved![2]}"`), 'utf8')).toBe(
        `${Array.from({ length: 30000 }, (_, i) => i + 1).join('\n')}\n`,
      )

      expect(await run('Start')).toMatchObject({ reason: 'completed' })
      expect(reread).toContain('15000\\n15001')
      expect((await results()).slice(3)).toEqual([
        expect.stringContaining('background task t1 started'),
        expect.stringContaining('background task t2 started'),
      ])
      const pid = await pidIn(join(root, 'jobwork', 'job.pid'))

      expect(await run('Stop')).toMatchObject({ reason: 'completed' })
      // The finished task's result reached the model once, as untrusted data, without a poll.
      const told = provider.calls.filter((request) =>
        JSON.stringify(request).includes(
          '<harness kind=\\"task\\" id=\\"t1\\" status=\\"exited\\" exit=\\"0\\"',
        ),
      )
      expect(told.length).toBeGreaterThan(0)
      expect(JSON.stringify(told[0])).toMatch(/<untrusted [^>]*><harness kind=\\"task\\" id=\\"t1\\"/)
      expect(JSON.stringify(told[0])).toContain('quick-task-output')
      expect((await results())[5]).toMatch(/^\[\{"type":"text","text":"stopped t2 \(command: cd jobwork/)
      expect(() => process.kill(pid, 0)).toThrow()

      const left = await pidIn(join(root, 'left.pid'))
      await session.close()
      expect(() => process.kill(left, 0)).toThrow()
    } finally {
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  60000,
)
