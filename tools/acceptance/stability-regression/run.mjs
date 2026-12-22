import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Run from the repository root. Real runs prepare one temporary profile from CI environment secrets.
const mode = process.argv[2] ?? 'simulated'
const root = await mkdtemp(join(tmpdir(), 'agnes-stability-run-'))
try {
  const env = { ...process.env }
  delete env.STABILITY_API_KEY
  delete env.STABILITY_PROVIDER_CONFIG
  let suite = 'tools/acceptance/stability-regression/'
  if (mode === 'real') {
    const { createCredentialStore } = await import('@agnes/host')
    const config = JSON.parse(process.env.STABILITY_PROVIDER_CONFIG || 'null')
    const key = process.env.STABILITY_API_KEY
    if (!config?.provider?.credentialRef || !/^[a-z0-9][a-z0-9-]*$/.test(config.profile) || !key)
      throw new Error('A real run requires a configured provider profile and credential')
    const dir = join(root, 'profiles', config.profile)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(join(dir, 'configuration.json'), JSON.stringify(config), { mode: 0o600 })
    await createCredentialStore({ root }).putApiKey(config.provider.credentialRef, key)
    env.AGNES_LOCAL_CLI = 'packages/cli/dist/local/agnes.mjs'
    env.AGNES_ACCEPTANCE_PROVIDER_PROFILE = config.profile
    env.AGNES_ACCEPTANCE_PROVIDER_HOME = root
    suite = 'tools/acceptance/shared-real-provider.e2e.test.ts'
  } else if (mode !== 'simulated') throw new Error('Expected simulated or real')
  console.log(
    mode === 'real' ? '[REAL] configured provider and resume' : '[SIMULATED] deterministic loopback matrix',
  )
  const result = spawnSync(
    process.execPath,
    ['tools/toolchain/run.mjs', 'exec', 'vitest', 'run', suite, '--maxWorkers=1'],
    { env, stdio: 'inherit' },
  )
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  await rm(root, { recursive: true, force: true })
}
