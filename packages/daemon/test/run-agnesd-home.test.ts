import { mkdtempSync, rmSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPrivateDirectorySync } from '@agnes/system-node'
import { expect, it, vi } from 'vitest'
import { useDesktopMcpBoot } from '../src/supervisor/assembly-launch-config.js'
import { runAgnesd } from '../src/supervisor/supervisor.js'

// An embedded launcher selects the home by argument alone. Workers read their home from the config
// the supervisor hands WorkerPool, so the argument must reach that config even when the process
// environment names a different home.
it('carries an explicit home argument into the supervisor config over AGH_HOME', async () => {
  const temporary = mkdtempSync(join(tmpdir(), 'agnes-run-home-'))
  const home = join(temporary, 'argument-home')
  createPrivateDirectorySync(home)
  vi.stubEnv('AGH_HOME', join(temporary, 'environment-home'))
  const boundary = new Error('config captured')
  let captured: string | undefined
  let bundleCount = 0
  try {
    await expect(
      runAgnesd(
        { profile: 'local-dev', home, workspace: home },
        {
          localWeb: { addr: '127.0.0.1:0', origin: 'http://127.0.0.1:4181' },
          desktopMcpBoot: true,
          startProduction: async (options) => {
            captured = options.config.home
            bundleCount = Object.keys(options.profile.bundleCatalog ?? {}).length
            expect(options.config.localWeb?.origin).toBe('http://127.0.0.1:4181')
            expect(options).not.toHaveProperty('desktopMcpBoot')
            throw boundary
          },
        },
      ),
    ).rejects.toBe(boundary)
    expect(captured).toBe(await realpath(home))
    expect(bundleCount).toBeGreaterThan(0)
  } finally {
    vi.unstubAllEnvs()
    rmSync(temporary, { recursive: true, force: true })
  }
})

it('selects the private MCP schedule only with an explicit hint and an exact local Web launch', () => {
  const addr = '127.0.0.1:0'
  const origin = 'http://127.0.0.1:4181'
  const marked = { desktopMcpBoot: true as const, localWeb: { addr, origin } }
  expect(useDesktopMcpBoot({}, marked)).toBe(true)
  expect(useDesktopMcpBoot({}, { localWeb: { addr, origin } })).toBe(false)
  expect(useDesktopMcpBoot({ localWebOrigin: origin }, { desktopMcpBoot: true })).toBe(false)
  expect(useDesktopMcpBoot({ ws: '127.0.0.1:9443' }, marked)).toBe(false)
  expect(useDesktopMcpBoot({}, { ...marked, localWeb: { addr, origin: `${origin}/` } })).toBe(false)
  expect(useDesktopMcpBoot({}, { ...marked, localWeb: { addr: '0.0.0.0:0', origin } })).toBe(false)
})
