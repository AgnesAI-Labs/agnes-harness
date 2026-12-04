import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sandboxImplementation, sandboxWorkspaceProbe } from '@agnes/base'
import { createPlatform } from '@agnes/host-infrastructure/adapters/platform'
import { resolveConfiguredExecutionPowerShell } from '@agnes/host-infrastructure/adapters/powershell'
import { createSandboxSeam } from '@agnes/host-infrastructure/sandbox-seam'
import * as processSpawn from '@agnes/system-node/process-spawn'
import { describe, expect, it, vi } from 'vitest'
import { createTestHost } from '../testkit/index.js'

describe.skipIf(process.platform !== 'win32')('Windows shell in a workspace-bound session', () => {
  it.each([
    'restricted',
    'unavailable',
    ...(process.env.AGH_TEST_INCOMPATIBLE_POWERSHELL
      ? ['full-access', 'restricted-explicit', 'full-access-auto']
      : []),
  ])(
    'opens a session and reports the shell outcome in %s mode',
    async (mode) => {
      const fullAccess = mode.startsWith('full-access')
      const unavailable = mode === 'unavailable'
      const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'agh-shell-session-')))
      const workspace = join(base, 'work')
      mkdirSync(workspace)
      const marker = join(workspace, 'business-started')
      const incompatible = process.env.AGH_TEST_INCOMPATIBLE_POWERSHELL
      const env: NodeJS.ProcessEnv = { ...process.env, LOCALAPPDATA: join(base, 'local') }
      if (unavailable) {
        env.AGNES_POWERSHELL = 'auto'
        const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
        env[pathKey] = `${env[pathKey] ?? ''};${workspace}`
      } else if (incompatible) {
        for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key]
        env.PATH = `${dirname(incompatible)};${env.SystemRoot}/System32`
        env.AGNES_POWERSHELL =
          mode === 'full-access' || mode === 'restricted-explicit' ? incompatible : 'auto'
        await expect(
          resolveConfiguredExecutionPowerShell({ ...env, AGNES_POWERSHELL: incompatible }, process.execPath),
        ).rejects.toMatchObject({
          code: 'E_POWERSHELL_UNAVAILABLE',
          attempts: [{ reason: 'restricted-execution-failed' }],
        })
      }
      using failedProbe = unavailable
        ? vi.spyOn(processSpawn, 'startWindowsJobProcess').mockRejectedValue(new Error('Job startup failed'))
        : undefined
      const { host } = await createTestHost({
        dataDir: join(base, 'home'),
        workspaceRoot: workspace,
        platform: createPlatform(),
        env,
        ...(mode === 'full-access-auto'
          ? {
              profileInputs: {
                user: {
                  name: 'local-dev',
                  permissions: { default: 'full-access', allowed: ['full-access'] },
                },
              },
            }
          : {}),
        packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
        packages: { '@agnes/base': { sandboxImplementation, sandboxWorkspaceProbe } },
        presets: {
          standard: {
            name: 'standard',
            extends: 'base',
            sandbox: fullAccess
              ? { level: 'L0', on_unavailable: 'allow' }
              : {
                  level: 'L1',
                  on_unavailable: 'allow-if-unimplemented',
                  windows_mode: 'write-restricted',
                },
          },
        },
        sandboxSeam: createSandboxSeam(),
        disableSessionTitle: true,
        approval: async (request) => ({ verdict: 'allowed-once', answeredBy: request.actor }),
        script: [
          [
            ...(unavailable ? [false, true] : [false]).map((persistent, ordinal) => ({
              type: 'toolcall_end' as const,
              call: {
                toolUseId: '',
                name: 'shell',
                args: {
                  command: `[IO.File]::WriteAllText('${marker.replaceAll("'", "''")}','ready'); Write-Output AGH_SESSION_OK; Write-Output "AGH_PS_MAJOR=$($PSVersionTable.PSVersion.Major)"; & "$env:SystemRoot/System32/whoami.exe" /groups /fo csv /nh | Select-String S-1-16 | ForEach-Object { $_.Line }`,
                  ...(persistent ? { persistent } : {}),
                },
                ordinal,
              },
              via: 'native' as const,
            })),
            { type: 'done', reason: 'toolUse' },
          ],
          [
            { type: 'text_delta', delta: 'done' },
            { type: 'done', reason: 'stop' },
          ],
        ],
      }).catch((error: unknown) => {
        rmSync(base, { recursive: true, force: true, maxRetries: 5 })
        throw error
      })
      failedProbe?.mockRestore()
      try {
        const key = 'windows-shell-session'
        const binding = host.acceptWorkspaceBinding(
          { version: 1, sessionKey: key, workspaceId: 'a'.repeat(64), revision: 1, canonicalRoot: workspace },
          key,
        )
        const session = await host.createSession({ key, binding })
        await session.enqueue('next-turn', {
          content: [{ type: 'text', text: 'print the marker' }],
          actor: session.d.actor,
          kind: 'prompt',
        })
        const outcome = await session.run({ until: 'turn-end', signal: AbortSignal.timeout(15_000) })
        expect(outcome.reason).toBe('completed')
        const results = await session.scan({ type: 'tool/result', limit: 10 })
        expect(results).toHaveLength(unavailable ? 2 : 1)
        if (unavailable || mode === 'restricted-explicit' || mode === 'full-access') {
          for (const result of results) {
            expect(result.data).toMatchObject({ isError: true })
            expect(JSON.stringify(result.data)).toContain('E_POWERSHELL_UNAVAILABLE')
            expect(JSON.stringify(result.data)).not.toContain('AGH_SESSION_OK')
          }
          expect(existsSync(marker)).toBe(false)
          return
        }
        expect(results[0]?.data, JSON.stringify(results[0]?.data)).toMatchObject({ isError: false })
        expect(JSON.stringify(results[0]?.data)).toContain('AGH_SESSION_OK')
        expect(
          JSON.stringify(results[0]?.data).includes('S-1-16-4096'),
          JSON.stringify(results[0]?.data),
        ).toBe(!fullAccess)
        if (incompatible) expect(JSON.stringify(results[0]?.data)).toContain('AGH_PS_MAJOR=5')
      } finally {
        await host.close()
        execFileSync('icacls', [base, '/reset', '/T', '/C', '/Q'], { stdio: 'ignore' })
        rmSync(base, { recursive: true, force: true, maxRetries: 5 })
      }
    },
    30_000,
  )
})
