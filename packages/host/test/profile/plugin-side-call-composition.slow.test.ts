import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLoader } from '@agnes/host-extensions/ext-host/loader'
import {
  capabilityHash,
  emptyLock,
  hashDirectory,
  type LockEntry,
  type RuntimePluginSnapshot,
  writeLock,
} from '@agnes/package-manager'
import { createPluginRow } from '@agnes/plugin-runtime/host'
import { expect, it } from 'vitest'
import {
  pluginHost,
  pluginRow,
  pluginSourceWith,
  scratch,
  targetOf,
} from '../assemble/plugin-extension-fixture.js'

const VENDOR = 'acme/asker'
const ROW = 'ext:acme/asker'
const INJECT = ['hooks', 'eventLog', 'self', 'tools', 'sideCall']

/** An installed plugin with one tool that may call models. */
function askerSource(): RuntimePluginSnapshot {
  const source = pluginSourceWith(
    [{ exportName: 'plugin', rowId: ROW, body: "ctx.tools.register(tool('ask_model'))" }],
    { vendor: VENDOR },
  )
  const { directory } = source.snapshot
  const manifestFile = join(directory, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  Object.assign(manifest.agnes.plugins[0], { inject: INJECT, capabilities: { model: true } })
  writeFileSync(manifestFile, JSON.stringify(manifest))
  const entry = join(directory, 'index.js')
  writeFileSync(
    entry,
    readFileSync(entry, 'utf8').replace(
      "inject: ['hooks', 'eventLog', 'self', 'tools']",
      `inject: ${JSON.stringify(INJECT)}`,
    ),
  )
  return {
    ...source,
    enabled: true,
    snapshot: {
      ...source.snapshot,
      treeIntegrity: hashDirectory(directory, { exclude: [] }),
      capabilityHash: capabilityHash({ dependencies: {} }),
    },
  }
}

/** Records the owner's decision the way package management does, before the worker hears of it. */
function decide(profileDir: string, source: RuntimePluginSnapshot, enabled: boolean) {
  const { version, integrity, treeIntegrity, capabilityHash: reviewed } = source.snapshot
  const at = new Date(0).toISOString()
  const entry: LockEntry = {
    version,
    integrity,
    treeIntegrity,
    source: { type: 'file', ref: 'file:fixture' },
    trust: 'trusted',
    license: 'MIT',
    dependencies: {},
    previous: null,
    state: { installed: at, trusted: at, enabled },
    trustDecision: { integrity, capabilityHash: reviewed, decidedAt: at },
  }
  writeLock(profileDir, {
    ...emptyLock('local-dev', '0.0.0'),
    resolvedProfileHash: `sha256-${'0'.repeat(64)}`,
    seams: Object.fromEntries(
      ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map((name) => [
        name,
        { provider: 'local' },
      ]),
    ),
    packages: { [VENDOR]: entry },
  })
}

it.each([
  ['the default composition enables', undefined],
  ['only a preset enables', 'asking'],
] as const)(
  'model calls of a row that %s follow the owner, also after the plugin is enabled again',
  async (_name, preset) => {
    const source = askerSource()
    const fixture = await pluginHost(source, {
      disableSessionTitle: true,
      extensionLoader: createLoader({ cacheDir: scratch(), hostRoot: process.cwd(), agnesVersion: '0.0.0' }),
      runtimePluginSources: async () => [source],
      allowed: ['standard', 'asking'],
      presets: {
        asking: {
          name: 'asking',
          extends: 'standard',
          composition: { plugins: { [ROW]: { enabled: true } } },
        },
      },
    })
    const profileDir = join(fixture.dataDir, 'profiles', 'local-dev')
    const target = (disabled: boolean) =>
      targetOf([
        createPluginRow({
          ...pluginRow(ROW, 'plugin', disabled, { vendor: VENDOR }),
          snapshotDigest: source.snapshot.integrity,
          exportName: 'plugin',
          inject: INJECT,
        }),
      ])
    const offByDefault = preset !== undefined
    const open = (key: string) =>
      fixture.host.createSession({ key, cwd: fixture.dataDir, ...(preset ? { preset } : {}) })
    const authorityOf = (session: Awaited<ReturnType<typeof open>>) => {
      const authority = session.currentTools().resolve('ask_model')?.source.sideCallAuthority
      if (!authority) throw new Error('the tool has no model call authority')
      return authority
    }
    try {
      decide(profileDir, source, true)
      expect((await fixture.host.applyRuntimeTarget(target(offByDefault))).ok).toBe(true)
      const before = await open('before')
      const authority = authorityOf(before)
      expect(authority.check()).toBe(true)
      const running = authority.signal

      decide(profileDir, source, false)
      expect((await fixture.host.applyRuntimeTarget(target(true))).ok).toBe(true)
      expect(running.aborted, 'a running call ends without another call asking').toBe(true)
      expect(authority.check()).toBe(false)

      decide(profileDir, source, true)
      expect((await fixture.host.applyRuntimeTarget(target(offByDefault))).ok).toBe(true)
      const after = await open('after')
      for (const session of [after, before]) {
        expect(authorityOf(session).check()).toBe(true)
        expect(authorityOf(session).signal.aborted).toBe(false)
      }
      await after.close()
      await before.close()
    } finally {
      await fixture.host.close()
    }
  },
  90_000,
)
