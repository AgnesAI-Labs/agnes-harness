import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BundleCatalog } from '@agnes/host-common/profile/composition'
import { pluginRowSource } from '@agnes/host-extensions/ext-host/row-extension-host'
import { readInstalledBundlesAsync } from '@agnes/host-providers/profile/bundles-reader'
import {
  bundledPluginSource,
  createPackageManager,
  DEFAULT_ENABLED_BUNDLED_PACKAGES,
  emptyLock,
  type LockState,
  lockState,
  parseSource,
  type RuntimePluginSnapshot,
  readLock,
  writeLock,
} from '@agnes/package-manager'
import { createSkillCandidateRegistry } from '@agnes/resource-control-runtime'
import { composeProductionRequestMedia } from '../../src/index.js'
import type { TestHostOptions, WireReply } from '../../testkit/index.js'

export const tool = (name: string, args: Record<string, unknown>): WireReply => ({ toolCall: { name, args } })
export const text = (value: string): WireReply => ({ text: value })
export const read = () => tool('read', { path: 'probe.txt' })
export const readSkill = (name: string) => tool('skill_read', { name })
export const shell = (command: string) => tool('shell', { command, persistent: false, timeoutMs: 3000 })

export function inlineImageMedia(): NonNullable<TestHostOptions['requestMedia']> {
  return composeProductionRequestMedia({
    // Only inline user attachments, no separate artifact source.
    readArtifact: async () => undefined,
    surfaceLimits: {
      maxLedgerEvents: 1_000,
      maxSurfaceNodes: 64,
      maxContentBlocks: 128,
      maxManifestEntries: 8,
      maxCandidateBytes: 1024 * 1024,
      maxCandidatePixels: 1024 * 1024,
    },
    mediaLimits: {
      maxManifestEntries: 8,
      maxSelectedImages: 4,
      maxSelectedBlocks: 8,
      maxBytesPerImage: 256 * 1024,
      maxDimensionPerImage: 512,
      maxPixelsPerImage: 512 * 512,
      maxSelectedBytes: 1024 * 1024,
      maxSelectedPixels: 1024 * 1024,
    },
  })
}

// Hold the first child reply until the edit, and hold restoration until the child's second request.
export function parallelReview(model: string, workerProtocol: string, effort: boolean) {
  const enter = effort
    ? tool('fusion_set_thinking', { level: 'medium' })
    : tool('fusion_switch_tier', { tier: 'worker' })
  const restore = effort
    ? tool('fusion_set_thinking', { level: 'restore' })
    : tool('fusion_switch_tier', { tier: 'planner' })
  const gate = new EventEmitter()
  const controller = new AbortController()
  const started = once(gate, 'started').then(() => enter)
  const edited = once(gate, 'edited').then(() => read())
  const continued = once(gate, 'continued').then(() => restore)
  let parentRequests = 0
  let childRequests = 0
  let timer: NodeJS.Timeout | undefined
  function close() {
    clearTimeout(timer)
    gate.emit('started')
    gate.emit('edited')
    gate.emit('continued')
  }
  const main = [
    tool('subagent_spawn', {
      task: 'Review the contract independently.',
      isolation: 'shared',
      model,
      wait: false,
    }),
    started,
    read(),
    tool('edit', { path: 'probe.txt', edits: [{ oldText: 'original', newText: 'integrated' }] }),
    continued,
    text('reviewed'),
  ]
  return {
    signal: controller.signal,
    close,
    respond(body: unknown) {
      if (JSON.stringify(body).includes(workerProtocol)) {
        if (++childRequests === 1) {
          gate.emit('started')
          return edited
        }
        gate.emit('continued')
        return text('contract reviewed')
      }
      if (++parentRequests === 1) {
        timer = setTimeout(() => {
          controller.abort(
            new Error(`Stalled review: ${parentRequests} main, ${childRequests} child requests`),
          )
          close()
        }, 9000)
      }
      const reply = main.shift()
      if (reply === continued) gate.emit('edited')
      return reply ?? text('unexpected extra request')
    },
  }
}

type Manifest = {
  name: string
  agnes?: {
    bundles?: Record<string, { launch: { preset: string } }>
    plugins?: Array<{ id: string; capabilities?: { services?: Array<{ name: string; scope: string }> } }>
  }
}

type StagedModelRelease = {
  id: string
  rowId: string
  owner: string
  bundle: string
  preset: string
  ref: string
}

export type InstalledRelease = {
  lock: LockState
  bundleCatalog: BundleCatalog
  snapshots: RuntimePluginSnapshot[]
}

export function releasePlugin(): StagedModelRelease {
  for (const release of DEFAULT_ENABLED_BUNDLED_PACKAGES) {
    const source = bundledPluginSource(release.ref)
    if (!source) continue
    const manifest: Manifest = JSON.parse(
      readFileSync(join(source.root, source.path, 'package.json'), 'utf8'),
    )
    const row = manifest.agnes?.plugins?.find((plugin) =>
      plugin.capabilities?.services?.some(
        (service) => service.scope === 'profile' && service.name === 'fusion.previewSelection',
      ),
    )
    if (!row) continue
    const bundle = Object.entries(manifest.agnes?.bundles ?? {})[0]
    assert(bundle, 'the release manifest must declare its session bundle')
    return {
      id: manifest.name,
      rowId: row.id,
      owner: pluginRowSource(row.id),
      bundle: `${manifest.name}#${bundle[0]}`,
      preset: bundle[1].launch.preset,
      ref: release.ref,
    }
  }
  throw new Error('the staged-model profile service is not in the release catalogue')
}

export async function installRelease(
  dataDir: string,
  profile: string,
  agnesVersion: string,
  plugin: StagedModelRelease,
): Promise<InstalledRelease> {
  const profileDir = join(dataDir, 'profiles', profile)
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  const lock = emptyLock(profile, agnesVersion)
  lock.resolvedProfileHash = `sha256-${'0'.repeat(64)}`
  lock.seams = Object.fromEntries(
    ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map((name) => [
      name,
      { provider: 'local' },
    ]),
  )
  lock.policySnapshot.capabilityCeiling = ['tools', 'hooks', 'services', 'store', 'events', 'projections']
  writeLock(profileDir, lock)
  const manager = createPackageManager({ dataDir, cwd: dataDir, agnesVersion })
  const source = parseSource(plugin.ref)
  const preview = await manager.inspect(profileDir, source)
  assert.deepEqual(preview.blockers, [])
  assert.equal(preview.id, plugin.id)
  assert(preview.bundledOrigin)
  assert(preview.capabilityHash)
  const installed = await manager.install(profileDir, source, { expectedIntegrity: preview.integrity })
  await manager.trust(profileDir, plugin.id, {
    integrity: preview.integrity,
    capabilityHash: preview.capabilityHash,
  })
  await manager.setEnabled(profileDir, plugin.id, true, { expectedInstalledIntegrity: preview.integrity })
  assert(installed.treeIntegrity)
  const pin = await manager.pinRuntimeSnapshot(profileDir, {
    pinId: randomUUID(),
    operationId: randomUUID(),
    packageId: plugin.id,
    purpose: 'active',
    selector: {
      kind: 'installed',
      expectedIntegrity: installed.integrity,
      expectedTreeIntegrity: installed.treeIntegrity,
    },
  })
  const installedLock = readLock(profileDir, { profile, agnesVersion })
  return {
    lock: lockState(installedLock, { profileDir }).lock,
    bundleCatalog: await readInstalledBundlesAsync(installedLock, dataDir, profile),
    snapshots: [{ snapshot: pin.snapshot, generation: 1, trusted: true, enabled: true }],
  }
}

export const ordinarySkill = 'fixture-review'
export const ordinarySkillBody = 'Compare the fixture text with the expected output.'

export async function ordinarySkillResources() {
  const registry = createSkillCandidateRegistry({ barrier: { quiesce: async (_id, publish) => publish({}) } })
  const sourceId = 'a'.repeat(64)
  const resourceId = `skill/user/user-agnes/${sourceId}`
  const revision = 'b'.repeat(64)
  const capabilityHash = 'c'.repeat(64)
  registry.replaceRoot('user-agnes', [
    {
      resourceId,
      name: ordinarySkill,
      description: 'Review the fixture text.',
      body: ordinarySkillBody,
      revision,
      capabilityHash,
      sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId },
      priority: 400,
    },
  ])
  registry.setControl({
    desired: [{ resourceId, state: 'enabled' }],
    trust: [{ resourceId, revision, capabilityHash, state: 'trusted' }],
  })
  await registry.activate('wire-skill-fixture', async () => undefined)
  return registry.snapshot()
}
