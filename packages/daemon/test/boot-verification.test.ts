import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPrivateDirectorySync } from '@agnes/system-node'
import { afterEach, expect, it, vi } from 'vitest'
import * as sources from '../../package-manager/src/sources.js'
import {
  verifiedDirectoryDigest,
  withoutPackageVerification,
} from '../../package-manager/src/verification-operation.js'
import { openBootVerification } from '../src/supervisor/boot-verification.js'
import { resolveDaemonProfile } from '../src/supervisor/scope.js'
import { runAgnesd, type startProductionSupervisor } from '../src/supervisor/supervisor.js'

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'agh-boot-verification-'))
  roots.push(dir)
  writeFileSync(join(dir, 'payload'), 'first')
  const tree = sources.hashDirectory(dir, { exclude: [] })
  const identity = {
    version: '1.0.0',
    integrity: sources.hashDirectory(dir),
    treeIntegrity: tree,
    capabilityHash: 'a'.repeat(64),
  }
  return { dir, identity }
}

it('shares one observation across boot steps and re-hashes in tasks that outlive or escape the boundary', async () => {
  const { dir, identity } = fixture()
  const hash = vi.spyOn(sources, 'hashDirectory')
  const boot = openBootVerification()
  let releaseLate!: () => void
  const lateGate = new Promise<void>((resolve) => {
    releaseLate = resolve
  })
  let late!: Promise<string>
  let escaped!: Promise<string>
  const step = boot.bind(async () => verifiedDirectoryDigest(dir, identity))
  await step()
  await step()
  expect(hash).toHaveBeenCalledTimes(1)
  await boot.bind(async () => {
    // A timer created inside a step (keeper prewarm, watcher, retry) that fires after boot.
    late = lateGate.then(
      () =>
        new Promise<string>((resolve) =>
          setTimeout(() => resolve(verifiedDirectoryDigest(dir, identity)), 0),
        ),
    )
    // A worker-socket style callback created through outside() never joins the live boundary.
    escaped = boot.outside(
      () =>
        new Promise<string>((resolve) =>
          setTimeout(() => resolve(verifiedDirectoryDigest(dir, identity)), 0),
        ),
    )
  })()
  expect(await escaped).toBe(identity.treeIntegrity)
  expect(hash).toHaveBeenCalledTimes(2)
  // A write inside the boundary clears the shared observation.
  await boot.bind(async () => withoutPackageVerification(() => undefined))()
  await step()
  expect(hash).toHaveBeenCalledTimes(3)
  await boot.end()
  await boot.end()
  writeFileSync(join(dir, 'payload'), 'changed after boot')
  releaseLate()
  expect(await late).not.toBe(identity.treeIntegrity)
  expect(await step()).not.toBe(identity.treeIntegrity)
})

it('closes the boundary when a boot step fails', async () => {
  const { dir, identity } = fixture()
  const boot = openBootVerification()
  await boot.bind(async () => verifiedDirectoryDigest(dir, identity))()
  await expect(
    boot.bind(async () => {
      throw new Error('boot failed')
    })(),
  ).rejects.toThrow('boot failed')
  writeFileSync(join(dir, 'payload'), 'changed')
  expect(await boot.bind(async () => verifiedDirectoryDigest(dir, identity))()).not.toBe(
    identity.treeIntegrity,
  )
})
