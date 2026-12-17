import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  capabilityHash,
  clientModuleRowIdForContribution,
  hashDirectory,
  RuntimeGenerationSnapshotStore,
  type RuntimePluginSnapshot,
} from '@agnes/package-manager'
import { buildRuntimeTarget, createPluginRow } from '@agnes/plugin-runtime/host'
import type { UiComponentDeclaration } from '@agnes/protocol/gen/extension-manifest'
import { afterEach, describe, expect, it } from 'vitest'
import {
  readOwnedUiComponentDeclarations,
  readPackageUiComponentDeclarations,
  readUiComponentDeclarations,
} from '../src/runtime/sessions/ui-component-declarations.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function declaration(kind: string, fallback = 'Fallback text'): UiComponentDeclaration {
  return {
    kind,
    propsSchema: {
      type: 'object',
      properties: { status: { type: 'string' } },
      required: ['status'],
      additionalProperties: false,
    },
    maxPropsBytes: 512,
    fallback,
    accessibility: { label: 'Status card', keyboard: true },
  }
}

function makeSource(
  root: string,
  packageId: string,
  integrityChar: string,
  declarations: readonly UiComponentDeclaration[],
  options: { trusted?: boolean; backendRowId?: string } = {},
): RuntimePluginSnapshot {
  const pkgDir = join(root, 'pkgs', `${packageId.replace(/[^a-z0-9]/gi, '_')}-${integrityChar}`)
  mkdirSync(join(pkgDir, 'dist'), { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: packageId, version: '1.0.0' }))
  writeFileSync(join(pkgDir, 'dist', 'index.js'), `export const id = ${JSON.stringify(packageId)}\n`)
  const integrity = `sha256-${integrityChar.repeat(64)}`
  return {
    generation: 1,
    trusted: options.trusted ?? true,
    snapshot: {
      snapshotId: integrity,
      integrity,
      profile: 'local-dev',
      packageId,
      version: '1.0.0',
      treeIntegrity: hashDirectory(pkgDir, { exclude: [] }),
      capabilityHash: capabilityHash({ dependencies: {} }),
      directory: pkgDir,
      contributions: [
        {
          kind: 'client',
          id: 'panel',
          ...(options.backendRowId ? { rowId: options.backendRowId } : {}),
          client: {
            id: 'panel',
            entry: './dist/index.js',
            intelligentComponents: [...declarations],
          },
        },
      ],
    },
  }
}

function pluginRow(
  id: string,
  source: RuntimePluginSnapshot,
  disabled = false,
): ReturnType<typeof createPluginRow> {
  return createPluginRow({
    id,
    plugin: `${source.snapshot.packageId}@${source.snapshot.snapshotId}/client`,
    snapshotDigest: source.snapshot.integrity,
    exportName: 'client',
    entryRevision: source.snapshot.integrity,
    extrasRevision: 'none',
    mountRevision: 'v1',
    runtime: 'in-process',
    disabled,
  })
}

describe('package-owned session UI component declarations', () => {
  it('scopes declarations by owning packageId, filters mismatched prefixes and disabled rows, returns [] when unpinned, and stays pinned across generations', () => {
    const root = mkdtempSync(join(tmpdir(), 'agnes-ui-decl-'))
    dirs.push(root)
    const profileDir = join(root, 'profiles', 'local-dev')
    mkdirSync(profileDir, { recursive: true })

    const alphaOwned = declaration('@acme/alpha/status-card@1', 'Alpha status')
    const alphaForeignKind = declaration('@acme/beta/spoofed-card@1', 'Spoofed by alpha')
    const betaOwned = declaration('@acme/beta/summary-card@1', 'Beta summary')
    const disabledClientOwned = declaration('@acme/disabled/card@1', 'Disabled client')
    const disabledBackendOwned = declaration('@acme/backend-off/card@1', 'Disabled backend')

    const alpha = makeSource(root, '@acme/alpha', 'a', [alphaOwned, alphaForeignKind])
    const beta = makeSource(root, '@acme/beta', 'b', [betaOwned])
    const disabledClient = makeSource(root, '@acme/disabled', 'c', [disabledClientOwned])
    const disabledBackend = makeSource(root, '@acme/backend-off', 'd', [disabledBackendOwned], {
      backendRowId: 'ext:@acme/backend-off/main',
    })

    const targetV1 = buildRuntimeTarget({
      rows: [
        pluginRow(clientModuleRowIdForContribution('@acme/alpha', 'panel', 1, 'panel'), alpha),
        pluginRow(clientModuleRowIdForContribution('@acme/beta', 'panel', 1, 'panel'), beta),
        pluginRow(
          clientModuleRowIdForContribution('@acme/disabled', 'panel', 1, 'panel'),
          disabledClient,
          true,
        ),
        pluginRow(
          clientModuleRowIdForContribution('@acme/backend-off', 'panel', 1, 'panel'),
          disabledBackend,
        ),
        pluginRow('ext:@acme/backend-off/main', disabledBackend, true),
      ],
      resources: { mcp: [], skills: {} },
      resourceRevision: '1'.repeat(64),
      compositeRevision: '2'.repeat(64),
    })

    const store = new RuntimeGenerationSnapshotStore(profileDir)
    const gen1 = store.create(targetV1, [alpha, beta, disabledClient, disabledBackend], 'test')
    store.pin('session-v1', gen1.id, [])

    expect(readPackageUiComponentDeclarations(profileDir, 'session-v1', '@acme/alpha')).toEqual([alphaOwned])
    expect(readPackageUiComponentDeclarations(profileDir, 'session-v1', '@acme/beta')).toEqual([betaOwned])
    expect(readPackageUiComponentDeclarations(profileDir, 'session-v1', '@acme/disabled')).toEqual([])
    expect(readPackageUiComponentDeclarations(profileDir, 'session-v1', '@acme/backend-off')).toEqual([])
    expect(readPackageUiComponentDeclarations(profileDir, 'session-v1', '@acme/unknown')).toEqual([])

    expect(readOwnedUiComponentDeclarations(profileDir, 'session-v1')).toEqual([
      { packageId: '@acme/alpha', declaration: alphaOwned },
      { packageId: '@acme/beta', declaration: betaOwned },
    ])
    expect(readUiComponentDeclarations(profileDir, 'session-v1')).toEqual([alphaOwned, betaOwned])

    // Unpinned legacy sessions must never inherit any installed generation's declarations.
    expect(readOwnedUiComponentDeclarations(profileDir, 'unpinned-session')).toEqual([])
    expect(readPackageUiComponentDeclarations(profileDir, 'unpinned-session', '@acme/alpha')).toEqual([])

    // Creating a newer generation with new declarations does not alter the pinned session's view.
    const alphaV2 = declaration('@acme/alpha/new-card@2', 'Alpha v2')
    const alphaNew = makeSource(root, '@acme/alpha', 'e', [alphaV2])
    const targetV2 = buildRuntimeTarget({
      rows: [pluginRow(clientModuleRowIdForContribution('@acme/alpha', 'panel', 1, 'panel'), alphaNew)],
      resources: { mcp: [], skills: {} },
      resourceRevision: '3'.repeat(64),
      compositeRevision: '4'.repeat(64),
    })
    const gen2 = store.create(targetV2, [alphaNew], 'test')
    store.pin('session-v2', gen2.id, [])

    expect(readPackageUiComponentDeclarations(profileDir, 'session-v1', '@acme/alpha')).toEqual([alphaOwned])
    expect(readPackageUiComponentDeclarations(profileDir, 'session-v2', '@acme/alpha')).toEqual([alphaV2])
    expect(readPackageUiComponentDeclarations(profileDir, 'unpinned-session', '@acme/alpha')).toEqual([])
  })
})
