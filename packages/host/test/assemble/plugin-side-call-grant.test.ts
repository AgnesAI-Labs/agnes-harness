import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ExtensionContext, PluginContextFacets } from '@agnes/extension-api'
import { hashDirectory, parseSource, type RuntimePluginSnapshot } from '@agnes/package-manager'
import { afterEach, expect, it } from 'vitest'
import { createTestHost } from '../../testkit/index.js'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const NAME = '@acme/asker'
const ROW = 'ext:acme.asker/main'

/** Boots a Host with one trusted third-party row and returns the `self` and `sessionWork` it got. */
async function mount(inject: string[], capabilities: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), 'agh-side-call-grant-'))
  roots.push(root)
  const directory = join(root, 'plugin')
  mkdirSync(directory)
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: NAME,
      version: '1.0.0',
      type: 'module',
      exports: './index.js',
      agnes: {
        plugins: [
          { id: ROW, export: 'main', runtime: 'in-process', apiRange: '^5.0.0', inject, capabilities },
        ],
      },
    }),
  )
  writeFileSync(join(directory, 'index.js'), 'export const main = {}')
  const digest = hashDirectory(directory)
  const from = parseSource('file:./plugin')
  const snapshot: RuntimePluginSnapshot = {
    snapshot: {
      packageId: NAME,
      version: '1.0.0',
      profile: 'local-dev',
      source: from,
      snapshotId: digest,
      integrity: digest,
      treeIntegrity: digest,
      capabilityHash: 'fixture',
      directory,
      contributions: [],
    },
    generation: 1,
    trusted: true,
    enabled: true,
  }
  const builtin = {
    version: '0.1.0',
    source: { type: 'builtin' as const, ref: 'builtin' },
    integrity: 'builtin:0.1.0',
    trust: 'builtin' as const,
    enabled: true,
  }
  let self: ExtensionContext | undefined
  let sessionWork: unknown = 'not injected'
  const h = await createTestHost({
    dataDir: join(root, 'home'),
    packageDirs: {
      '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)),
      '@agnes/code': fileURLToPath(new URL('../../../code', import.meta.url)),
      [NAME]: directory,
    },
    lock: {
      packages: {
        '@agnes/base': builtin,
        '@agnes/code': builtin,
        '@agnes/ai': builtin,
        [NAME]: { version: '1.0.0', source: from, integrity: digest, trust: 'trusted', enabled: true },
      },
    },
    profileInputs: {
      user: {
        name: 'local-dev',
        packages: [{ id: NAME, source: 'file:./plugin' }],
        composition: { plugins: { [ROW]: { enabled: true } } },
      },
    },
    runtimePluginSnapshots: [snapshot],
    runtimePluginCatalogue: [snapshot],
    extensionLoader: {
      import: async () => ({
        main: {
          inject,
          apply(plugin: PluginContextFacets) {
            self = plugin.self
            if (!inject.includes('sessionWork')) return
            try {
              plugin.sessionWork?.register({ name: 'probe', observe() {}, async run() {} })
              sessionWork = 'granted'
            } catch (error) {
              sessionWork = String(error)
            }
          },
        },
      }),
    },
  })
  return { close: () => h.host.close(), self: () => self, sessionWork: () => sessionWork }
}

it.each([
  ['both halves', ['self', 'sideCall'], { model: true }, true],
  ['only the injection', ['self', 'sideCall'], {}, false],
  ['only the capability', ['self'], { model: true }, false],
] as const)(
  'grants model calls to a trusted plugin that declares %s',
  async (_name, inject, caps, granted) => {
    const f = await mount([...inject], caps)
    try {
      expect(f.self()).toBeDefined()
      expect(f.self()?.sideModels !== undefined).toBe(granted)
      if (granted)
        expect(await f.self()?.sideModels?.list()).toContainEqual(expect.objectContaining({ default: true }))
    } finally {
      await f.close()
    }
  },
)

it('grants nothing else: background session work stays with named releases', async () => {
  const f = await mount(['self', 'sideCall', 'sessionWork'], { model: true, sessionWork: true })
  try {
    expect(f.self()?.sideModels).toBeDefined()
    expect(f.sessionWork()).toContain('not granted')
  } finally {
    await f.close()
  }
})
