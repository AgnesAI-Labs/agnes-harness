import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import * as host from '@agnes/host'
import {
  createPlatform,
  fileSecretsDir,
  isHostError,
  readConfigurationProfileInputs,
  resolveProfile,
} from '@agnes/host'
import {
  activeRuntimePinId,
  createPackageManager,
  emptyLock,
  parseSource,
  writeLock,
} from '@agnes/package-manager'
import { hasPrivateDaclSync } from '@agnes/system-node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  acquireDaemonOfflineMaintenance,
  acquireDaemonStartup,
  canonicalPath,
  DaemonDiscoveryError,
  DaemonStartupBusyError,
  publishDaemonDiscovery,
  readDaemonDiscovery,
  readDaemonWebCredential,
  removeDaemonDiscovery,
  resolveDaemonProfile,
  resolveDaemonScope,
  runDaemonControl,
} from '../src/index.js'
import { acquireDaemonMutationLock } from '../src/supervisor/mutation-lock.js'
import { acquireOwnerLock } from '../src/supervisor/owner-lock.js'

const roots: string[] = []
async function makePublic(file: string): Promise<void> {
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot
    if (!systemRoot) throw new Error('SystemRoot missing')
    execFileSync(join(systemRoot, 'System32', 'icacls.exe'), [file, '/grant', '*S-1-1-0:R'], {
      windowsHide: true,
    })
    expect(hasPrivateDaclSync(file)).toBe(false)
  } else await chmod(file, 0o644)
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function root(prefix: string): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), prefix))
  roots.push(value)
  return value
}

describe('shared daemon scope', () => {
  it('applies explicit, environment and default precedence and excludes cwd from identity', async () => {
    const home = await root('agnes-scope-home-')
    const workspace = await root('agnes-scope-work-')
    const otherWorkspace = await root('agnes-scope-other-')
    const fromEnvironment = await resolveDaemonScope({
      env: { AGH_HOME: home, AGNES_PROFILE: 'local-dev', HOME: '/ignored' },
      workspace,
      dataDir: join(home, 'state'),
    })
    const fromAnotherCwd = await resolveDaemonScope({
      env: { AGH_HOME: home, AGNES_PROFILE: 'local-dev', HOME: '/ignored' },
      workspace: otherWorkspace,
      dataDir: join(home, 'state'),
    })
    expect(fromEnvironment.home).toBe(await canonicalPath(home))
    expect(fromEnvironment.profile).toBe('local-dev')
    expect(fromEnvironment.dataDir).toBe(await canonicalPath(join(home, 'state')))
    expect(fromAnotherCwd.scopeID).toBe(fromEnvironment.scopeID)

    const explicit = await resolveDaemonScope({
      env: { AGH_HOME: '/wrong', AGNES_PROFILE: 'enterprise', HOME: '/wrong-home' },
      home,
      profile: 'local-dev',
      workspace,
      dataDir: join(home, 'explicit'),
    })
    expect(explicit.scopeID).not.toBe(fromEnvironment.scopeID)
    expect(explicit.profileDir).toBe(join(await canonicalPath(home), 'profiles', 'local-dev'))
  })

  it('reads the Host profile layer and canonicalizes symlinked ancestors', async () => {
    const home = await root('agnes-scope-profile-')
    const workspace = await root('agnes-scope-workspace-')
    const alias = await root('agnes-scope-alias-')
    const osHome = await root('agnes-os-home-')
    await mkdir(join(home, 'profiles', 'enterprise'), { recursive: true })
    await writeFile(
      join(home, 'profiles', 'enterprise', 'profile.yaml'),
      'name: enterprise\ndataDir: ~/profile-data\ncacheDir: ~/cache\n',
    )
    await symlink(home, join(alias, 'home-link'), process.platform === 'win32' ? 'junction' : 'dir')
    const scope = await resolveDaemonScope({
      env: { HOME: osHome },
      home: join(alias, 'home-link'),
      profile: 'enterprise',
      workspace,
    })
    expect(scope.home).toBe(await canonicalPath(home))
    expect(scope.dataDir).toBe(await canonicalPath(join(osHome, 'profile-data')))
    expect(scope.profileDir).toBe(join(scope.home, 'profiles', 'enterprise'))
  })

  it('rejects a corrupt package lock by default and only derives recovery scope when explicitly enabled', async () => {
    const home = await root('agnes-scope-corrupt-lock-')
    const workspace = await root('agnes-scope-corrupt-workspace-')
    const lock = join(home, 'profiles', 'local-dev', 'agnes-lock.json')
    await mkdir(join(home, 'profiles', 'local-dev'), { recursive: true })
    await writeFile(lock, '{ corrupt-lock')
    await expect(resolveDaemonScope({ home, workspace, profile: 'local-dev' })).rejects.toMatchObject({
      code: 'E_LOCK_MISMATCH',
    })
    const recovered = await resolveDaemonScope({
      home,
      workspace,
      profile: 'local-dev',
      allowPackageRecovery: true,
    })
    expect(recovered.profileDir).toBe(join(await canonicalPath(home), 'profiles', 'local-dev'))
    expect(await readFile(lock, 'utf8')).toBe('{ corrupt-lock')
  })

  it('pins a fresh file store to the home secrets directory and keeps an explicit path', async () => {
    const home = await root('agnes-secrets-pin-')
    const workspace = await root('agnes-secrets-pin-work-')
    const localScope = await resolveDaemonScope({ home, workspace, profile: 'local-dev' })
    const local = await resolveDaemonProfile(localScope)
    await mkdir(localScope.profileDir, { recursive: true })
    await writeFile(
      join(localScope.profileDir, 'bundle-selection.json'),
      JSON.stringify({ revision: 1, bundles: ['@agnes/missing#main'] }),
    )
    await expect(resolveDaemonProfile(localScope)).rejects.toThrow()
    expect((await resolveDaemonProfile(localScope, { adminBundles: [] })).profile.hash).toBe(
      local.profile.hash,
    )
    expect(local.profile.adapters.secrets).toEqual({
      kind: 'file',
      path: fileSecretsDir(localScope.home),
    })
    const enterpriseScope = await resolveDaemonScope({ home, workspace, profile: 'enterprise' })
    const enterprise = await resolveDaemonProfile(enterpriseScope)
    expect(enterprise.profile.adapters.secrets).toEqual({ kind: 'file', path: '/etc/agnes/secrets' })
  })

  it('boots with trusted admin-enabled code while respecting disabled and untrusted packages', async () => {
    const home = await root('agnes-admin-code-')
    const workspace = await root('agnes-admin-code-work-')
    const scope = await resolveDaemonScope({ home, workspace, profile: 'local-dev' })
    const initial = (await resolveDaemonProfile(scope)).profile
    await mkdir(scope.profileDir, { recursive: true })
    const now = '2026-10-08T00:00:00.000Z'
    writeLock(scope.profileDir, {
      ...emptyLock('local-dev', '0.0.0'),
      resolvedProfileHash: initial.hash,
      seams: initial.seams,
      packages: Object.fromEntries(
        ['disabled', 'untrusted', 'explicit'].map((name) => [
          `@example/${name}`,
          {
            version: '1.2.3',
            source: { type: 'npm', ref: `@example/${name}@1.2.3` },
            integrity: `sha256-${'a'.repeat(64)}`,
            trust: 'trusted',
            license: 'MIT',
            state: {
              installed: now,
              trusted: name === 'untrusted' ? null : now,
              enabled: name !== 'disabled',
            },
            releasedAt: now,
            dependencies: {},
            previous: null,
          },
        ]),
      ),
    })
    const sourceDir = join(workspace, 'enabled')
    await mkdir(sourceDir)
    await writeFile(
      join(sourceDir, 'package.json'),
      JSON.stringify({
        name: '@example/enabled',
        version: '1.2.3',
        license: 'MIT',
        exports: './index.mjs',
        agnes: { plugins: [{ apiRange: '^5.0.0', export: 'main', id: 'ext:example/enabled' }] },
      }),
    )
    await writeFile(join(sourceDir, 'index.mjs'), 'export const main = { apply() {} }')
    const manager = createPackageManager({ dataDir: scope.dataDir, cwd: workspace, agnesVersion: '0.0.0' })
    const source = parseSource(`file:${sourceDir.split(sep).join('/')}`)
    const preview = await manager.inspect(scope.profileDir, source)
    await manager.install(scope.profileDir, source, { expectedIntegrity: preview.integrity })
    const installed = (await manager.inventory(scope.profileDir)).packages.find(
      (pkg) => pkg.id === '@example/enabled',
    )
    if (!installed?.entry.treeIntegrity) throw new Error('missing installed snapshot')
    await manager.trust(scope.profileDir, installed.id, {
      integrity: installed.entry.integrity,
      capabilityHash: installed.capabilityHash,
    })
    await manager.setEnabled(scope.profileDir, installed.id, true)
    // Enabled inventory alone must not become executable before target publication has pinned it.
    expect((await resolveDaemonProfile(scope)).profile.packages.some((pkg) => pkg.id === installed.id)).toBe(
      false,
    )
    const pinId = activeRuntimePinId({ packageId: installed.id, integrity: installed.entry.integrity })
    await manager.pinRuntimeSnapshot(scope.profileDir, {
      pinId,
      operationId: pinId,
      packageId: installed.id,
      purpose: 'active',
      selector: {
        kind: 'installed',
        expectedIntegrity: installed.entry.integrity,
        expectedTreeIntegrity: installed.entry.treeIntegrity,
      },
    })
    await writeFile(
      join(scope.profileDir, 'profile.yaml'),
      'packages:\n  - id: "@example/explicit"\n    source: installed\n    enabled: false\n',
    )
    const sourceManifest = join(sourceDir, 'package.json')
    const manifest = JSON.parse(await readFile(sourceManifest, 'utf8'))
    await writeFile(sourceManifest, JSON.stringify({ ...manifest, version: '1.2.4' }))
    const interrupted = createPackageManager({
      dataDir: scope.dataDir,
      cwd: workspace,
      agnesVersion: '0.0.0',
      references: async () => [],
      checkpoint(point) {
        if (point === 'new-moved') throw new Error('interrupted update')
      },
    })
    const after = await interrupted.inspect(scope.profileDir, source)
    await expect(
      interrupted.update(scope.profileDir, installed.id, source, { expectedIntegrity: after.integrity }),
    ).rejects.toThrow('interrupted update')
    const journal = join(scope.profileDir, '.agnes-package-transaction.json')
    await expect(readFile(journal)).resolves.toBeDefined()
    const resolved = (await resolveDaemonProfile(scope)).profile
    expect(resolved.packages.filter((pkg) => pkg.id.startsWith('@example/'))).toEqual([
      expect.objectContaining({
        id: '@example/enabled',
        version: '1.2.3',
        integrity: installed.entry.integrity,
        enabled: true,
      }),
      expect.objectContaining({ id: '@example/explicit', enabled: false }),
    ])
    await expect(readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' })
    // Stopped after the lock named the update, before the runtime target pinned it: the package
    // still boots, on the only snapshot the runtime had, and the lock keeps the update.
    await writeFile(sourceManifest, JSON.stringify({ ...manifest, version: '1.2.5' }))
    const stopped = createPackageManager({
      dataDir: scope.dataDir,
      cwd: workspace,
      agnesVersion: '0.0.0',
      references: async () => [],
      checkpoint(point) {
        if (point === 'lock-written') throw new Error('stopped after the lock')
      },
    })
    const next = await stopped.inspect(scope.profileDir, source)
    if (!next.capabilityHash) throw new Error('missing capability hash')
    await expect(
      stopped.update(scope.profileDir, installed.id, source, {
        expectedIntegrity: next.integrity,
        activation: {
          expectedInstalledIntegrity: installed.entry.integrity,
          trust: { integrity: next.integrity, capabilityHash: next.capabilityHash },
        },
      }),
    ).rejects.toThrow('stopped after the lock')
    await expect(readFile(journal)).resolves.toBeDefined()
    expect(
      (await resolveDaemonProfile(scope)).profile.packages.find((pkg) => pkg.id === installed.id),
    ).toMatchObject({ version: '1.2.3', integrity: installed.entry.integrity, enabled: true })
    expect(
      (await manager.inventory(scope.profileDir)).packages.find((pkg) => pkg.id === installed.id),
    ).toMatchObject({ enabled: true, trusted: true, entry: { version: '1.2.5', integrity: next.integrity } })
    expect((await resolveDaemonScope({ home, workspace, profile: 'local-dev' })).scopeID).toBe(scope.scopeID)
  })

  // The actual bug this pair of packages used to have: daemon's own default (home/data) and Host's
  // own default, taken independently for the same home the way `agnes doctor` or a plain `bootLocal`
  // run would, used to land in two different directories with nothing to say so. Naming the
  // equality here, rather than trusting that fixing one side fixed both.
  it('computes the exact same default dataDir as Host resolves independently for the same home', async () => {
    const home = await root('agnes-scope-equal-data-')
    const workspace = await root('agnes-scope-equal-work-')
    const scope = await resolveDaemonScope({ home, workspace, profile: 'local-dev' })

    const inputs = await readConfigurationProfileInputs({
      home,
      workspaceRoot: workspace,
      profile: 'local-dev',
      agnesVersion: '0.0.0',
    })
    const platform = createPlatform()
    await platform.probe({ root: workspace })
    const hostProfile = await resolveProfile(inputs, {
      platform: platform.snapshot(),
      agnesVersion: '0.0.0',
      now: new Date().toISOString(),
      // The same value bootLocal passes: an unconfigured profile's default is meant to sit under
      // whichever home the caller names, not under whatever the OS account's home happens to be.
      homeDir: await canonicalPath(home),
    })

    expect(scope.dataDir).toBe(await canonicalPath(hostProfile.dataDir))
    expect(scope.dataDir).toBe(join(await canonicalPath(home), 'data'))
  })

  it.each(['AGH_HOME'])(
    'refuses a relative %s from the environment instead of resolving it against process.cwd()',
    async (variable) => {
      const workspace = await root('agnes-scope-relative-home-')
      const error = await resolveDaemonScope({
        // HOME is a temp dir so a regression that ignores the variable cannot reach the real ~/.agh.
        env: { [variable]: 'relative/agnes', HOME: workspace },
        workspace,
      }).catch((e: unknown) => e)
      expect(isHostError(error, 'E_HOME_INVALID')).toBe(true)
      expect((error as Error).message).toContain(`${variable} must be`)
      expect((error as Error).message).toContain('relative/agnes')
    },
  )

  it('resolves the home from the current AGH_HOME setting', async () => {
    const home = await root('agh-scope-env-')
    const workspace = await root('agh-scope-env-work-')
    const osHome = await root('agh-scope-env-os-')
    const scope = await resolveDaemonScope({
      env: { AGH_HOME: home, HOME: osHome },
      workspace,
      profile: 'local-dev',
      dataDir: join(workspace, 'state'),
    })
    expect(scope.home).toBe(await canonicalPath(home))
  })

  it.each([false, true])('refuses retired AGNES_HOME, including alongside AGH_HOME (%s)', async (current) => {
    const workspace = await root('agh-scope-retired-home-')
    await expect(
      resolveDaemonScope({
        env: { AGNES_HOME: 'relative/agnes', ...(current ? { AGH_HOME: workspace } : {}), HOME: workspace },
        workspace,
      }),
    ).rejects.toMatchObject({
      code: 'E_HOME_INVALID',
      detail: { variable: 'AGNES_HOME', reason: 'clean-home-required' },
    })
  })

  it('defaults the home to <HOME>/.agh when neither AGH_HOME nor AGNES_HOME is set', async () => {
    const osHome = await root('agh-scope-default-os-')
    const workspace = await root('agh-scope-default-work-')
    const scope = await resolveDaemonScope({
      env: { HOME: osHome },
      workspace,
      profile: 'local-dev',
      dataDir: join(workspace, 'state'),
    })
    expect(scope.home).toBe(join(await canonicalPath(osHome), '.agh'))
    expect(scope.profileDir).toBe(join(await canonicalPath(osHome), '.agh', 'profiles', 'local-dev'))
  })
})

describe('generation-bound discovery and Web credential', () => {
  it('publishes only validated nonsecret endpoint data and reads the private token separately', async () => {
    const dataDir = await root('agnes-discovery-')
    const workspace = await root('agnes-discovery-work-')
    const scope = await resolveDaemonScope({ home: dataDir, workspace, profile: 'local-dev', dataDir })
    const processIdentity = async () => ({ state: 'alive' as const, startId: 'foundation-test' })
    const lock = await acquireOwnerLock(dataDir, {
      socketPath: join(dataDir, 'daemon', 'agnesd.sock'),
      processIdentity,
    })
    try {
      const descriptor = await publishDaemonDiscovery(scope, {
        owner: lock.owner,
        socketPath: lock.owner.socketPath,
        profileHash: 'sha256-profile',
        web: {
          url: 'ws://127.0.0.1:43111/',
          origin: 'http://127.0.0.1:4177',
          token: 'a'.repeat(48),
        },
      })
      expect(descriptor.profileHash).toBe('sha256-profile')
      const raw = await readFile(scope.discoveryPath, 'utf8')
      if (process.platform === 'win32') {
        expect(hasPrivateDaclSync(scope.discoveryPath)).toBe(true)
        expect(hasPrivateDaclSync(scope.webCredentialPath)).toBe(true)
      }
      expect(raw).not.toContain('a'.repeat(48))
      expect(await readDaemonDiscovery(scope, { processIdentity })).toEqual(descriptor)
      expect(await readDaemonWebCredential(scope, { processIdentity })).toBe('a'.repeat(48))
      for (const contents of [Buffer.from([0xff]), Buffer.alloc(65537, 32)]) {
        await writeFile(scope.discoveryPath, contents)
        await expect(readDaemonDiscovery(scope, { processIdentity })).rejects.toBeInstanceOf(
          DaemonDiscoveryError,
        )
        await writeFile(scope.discoveryPath, raw)
      }
      if (process.platform === 'win32') {
        const alias = join(dataDir, 'discovery-hardlink')
        await link(scope.discoveryPath, alias)
        try {
          await expect(readDaemonDiscovery(scope, { processIdentity })).rejects.toBeInstanceOf(
            DaemonDiscoveryError,
          )
        } finally {
          await unlink(alias)
        }
      }
      await expect(
        readDaemonDiscovery(scope, {
          processIdentity,
          expectedWeb: { url: 'ws://127.0.0.1:43112/', origin: 'http://127.0.0.1:4177' },
        }),
      ).rejects.toBeInstanceOf(DaemonDiscoveryError)
      await makePublic(scope.webCredentialPath)
      await expect(readDaemonWebCredential(scope, { processIdentity })).rejects.toBeInstanceOf(
        DaemonDiscoveryError,
      )
      await publishDaemonDiscovery(scope, {
        owner: lock.owner,
        socketPath: lock.owner.socketPath,
        profileHash: 'sha256-profile',
        web: {
          url: 'ws://127.0.0.1:43111/',
          origin: 'http://127.0.0.1:4177',
          token: 'a'.repeat(48),
        },
      })
      const credential = JSON.parse(await readFile(scope.webCredentialPath, 'utf8')) as Record<
        string,
        unknown
      >
      await writeFile(scope.webCredentialPath, JSON.stringify({ ...credential, token: 123 }))
      await expect(readDaemonWebCredential(scope, { processIdentity })).rejects.toBeInstanceOf(
        DaemonDiscoveryError,
      )
      await publishDaemonDiscovery(scope, {
        owner: lock.owner,
        socketPath: lock.owner.socketPath,
        profileHash: 'sha256-profile',
      })
      await expect(
        readDaemonDiscovery(scope, {
          processIdentity,
          expectedWeb: { url: 'ws://127.0.0.1:43111/', origin: 'http://127.0.0.1:4177' },
        }),
      ).rejects.toBeInstanceOf(DaemonDiscoveryError)
      const current = JSON.parse(await readFile(scope.discoveryPath, 'utf8')) as Record<string, unknown>
      await writeFile(scope.discoveryPath, JSON.stringify({ ...current, capabilities: ['unix', 'bogus'] }))
      await expect(readDaemonDiscovery(scope, { processIdentity })).rejects.toBeInstanceOf(
        DaemonDiscoveryError,
      )
    } finally {
      await lock.release()
    }
  })

  it('keeps legacy discovery usable after verified migration and calendar drift', async () => {
    const dataDir = await root('agnes-discovery-legacy-')
    const scope = await resolveDaemonScope({ home: dataDir, profile: 'local-dev', dataDir })
    const oldId = `darwin:1000.000000:${process.pid}:2000.000002`
    const newId = `darwin:11111111-2222-3333-4444-555555555555:${process.pid}:2000.000002`
    const lock = await acquireOwnerLock(dataDir, {
      socketPath: join(dataDir, 'daemon', 'agnesd.sock'),
      processIdentity: async () => ({ state: 'alive', startId: oldId }),
    })
    const descriptor = await publishDaemonDiscovery(scope, {
      owner: lock.owner,
      socketPath: lock.owner.socketPath,
      profileHash: 'sha256-profile',
    })
    const probe = vi.spyOn(host, 'legacyMacosProcessIdentity')
    const processIdentity = async () => ({ state: 'alive' as const, startId: newId })
    try {
      probe.mockResolvedValue({
        identity: { state: 'alive', startId: newId },
        legacyStartId: oldId.replace('1000.000000', '999.925027'),
      })
      await expect(readDaemonDiscovery(scope, { processIdentity })).rejects.toThrow('identity is unavailable')
      const output: string[] = []
      expect(
        await runDaemonControl(
          { command: 'status', home: scope.home, profile: 'local-dev', dataDir },
          {
            processIdentity,
            write: (text) => output.push(text),
          },
        ),
      ).toBe(0)
      expect(JSON.parse(output.join('')).running).toBe(true)
      await expect(
        runDaemonControl(
          { command: 'stop', home: scope.home, profile: 'local-dev', dataDir },
          { processIdentity },
        ),
      ).rejects.toThrow('identity is unavailable')
      probe.mockResolvedValue({ identity: { state: 'alive', startId: newId }, legacyStartId: oldId })
      expect(await readDaemonDiscovery(scope, { processIdentity })).toEqual(descriptor)
      probe.mockResolvedValue({
        identity: { state: 'alive', startId: newId },
        legacyStartId: oldId.replace('1000.000000', '999.925027'),
      })
      expect(await readDaemonDiscovery(scope, { processIdentity })).toEqual(descriptor)
      expect(
        await readDaemonDiscovery(scope, {
          processIdentity: async () => ({ state: 'alive', startId: newId.replace('11111111', 'aaaaaaaa') }),
        }),
      ).toBeNull()
    } finally {
      probe.mockRestore()
      await lock.release() // Old-format owner bytes still let the old daemon release normally.
    }
  })

  it('treats a proven dead/reused owner as absent but refuses unknown identity', async () => {
    const dataDir = await root('agnes-discovery-identity-')
    const scope = await resolveDaemonScope({ home: dataDir, profile: 'local-dev', dataDir })
    const lock = await acquireOwnerLock(dataDir, {
      socketPath: join(dataDir, 'daemon', 'agnesd.sock'),
      processIdentity: async () => ({ state: 'alive' as const, startId: 'identity-test' }),
    })
    await publishDaemonDiscovery(scope, {
      owner: lock.owner,
      socketPath: lock.owner.socketPath,
      profileHash: 'sha256-profile',
    })
    await expect(
      readDaemonDiscovery(scope, { processIdentity: async () => ({ state: 'dead' as const }) }),
    ).resolves.toBeNull()
    const changed = await resolveDaemonScope({
      home: dataDir,
      profile: 'enterprise',
      dataDir: join(dataDir, 'new-data'),
    })
    await expect(
      readDaemonDiscovery(changed, { processIdentity: async () => ({ state: 'dead' as const }) }),
    ).resolves.toBeNull()

    // The refusal says why, so a launcher can tell a missing native helper from a permission fault.
    const refusals: Array<[string, (pid: number) => Promise<host.ProcessIdentity>]> = [
      ['EPERM', async () => ({ state: 'unknown', reason: 'EPERM' })],
      ['helper unavailable', async () => ({ state: 'unknown', reason: 'helper unavailable' })],
      [
        'identity query failed',
        () => {
          throw new Error('synchronous lookup error')
        },
      ],
      ['identity query failed', () => Promise.reject(new Error('asynchronous lookup error'))],
    ]
    for (const [reason, processIdentity] of refusals) {
      await expect(readDaemonDiscovery(scope, { processIdentity })).rejects.toMatchObject({
        message: 'daemon discovery owner identity is unavailable',
        code: 'E_DAEMON_DISCOVERY',
        reason,
      })
    }
    await expect(
      readDaemonDiscovery(scope, {
        processIdentity: async (pid) =>
          pid === lock.owner.pid ? { state: 'alive', startId: lock.owner.processStartId } : { state: 'dead' },
      }),
    ).resolves.toMatchObject({ owner: { pid: lock.owner.pid, generation: lock.owner.generation } })
    await lock.release()

    // A newly acquired owner may briefly see the previous generation's descriptor before it
    // publishes its own ready record. That stale file must not block crash recovery.
    const replacement = await acquireOwnerLock(dataDir, {
      socketPath: join(dataDir, 'daemon', 'agnesd.sock'),
      processIdentity: async () => ({ state: 'alive' as const, startId: 'identity-test' }),
    })
    await expect(
      readDaemonDiscovery(scope, {
        processIdentity: async () => ({ state: 'alive' as const, startId: 'identity-test' }),
      }),
    ).resolves.toBeNull()
    await replacement.release()
  })
})

describe('startup coordination', () => {
  it('serializes one canonical home across data directories, profiles and aliases', async () => {
    const home = await root('agh-home-owner-')
    const alias = await root('agh-home-alias-')
    await symlink(home, join(alias, 'home'), process.platform === 'win32' ? 'junction' : 'dir')
    const firstScope = await resolveDaemonScope({ home, profile: 'local-dev', dataDir: join(home, 'a') })
    const secondScope = await resolveDaemonScope({
      home: join(alias, 'home'),
      profile: 'enterprise',
      dataDir: join(home, 'b'),
    })
    expect(secondScope.discoveryPath).toBe(firstScope.discoveryPath)
    const first = acquireDaemonStartup(firstScope)
    try {
      expect(() => acquireDaemonStartup(secondScope)).toThrow(DaemonStartupBusyError)
    } finally {
      first.release()
    }
  })

  it('has a recognizable busy failure and an idempotent release', async () => {
    const dataDir = await root('agnes-startup-lock-')
    const scope = await resolveDaemonScope({ home: dataDir, profile: 'local-dev', dataDir })
    const first = acquireDaemonStartup(scope)
    expect(() => acquireDaemonStartup(scope)).toThrow(DaemonStartupBusyError)
    first.release()
    expect(() => first.release()).not.toThrow()
    const second = acquireDaemonStartup(scope)
    second.release()
  })

  it('holds both launcher and daemon-owner locks for offline maintenance', async () => {
    const dataDir = await root('agnes-offline-maintenance-lock-')
    const scope = await resolveDaemonScope({ home: dataDir, profile: 'local-dev', dataDir })
    const maintenance = acquireDaemonOfflineMaintenance(scope)
    expect(() => acquireDaemonStartup(scope)).toThrow(DaemonStartupBusyError)
    expect(() => acquireDaemonMutationLock(dataDir)).toThrow('lock is held')
    maintenance.release()
    expect(() => maintenance.release()).not.toThrow()

    const daemonOwner = acquireDaemonMutationLock(dataDir)
    expect(() => acquireDaemonOfflineMaintenance(scope)).toThrow('lock is held')
    daemonOwner.release()
    const startup = acquireDaemonStartup(scope)
    startup.release()
  })
})

describe('generation-bound discovery cleanup', () => {
  it('preserves malformed or wrong-mode records until ownership can be proven', async () => {
    const dataDir = await root('agnes-discovery-cleanup-')
    const scope = await resolveDaemonScope({ home: dataDir, profile: 'local-dev', dataDir })
    const lock = await acquireOwnerLock(dataDir, {
      socketPath: join(dataDir, 'daemon', 'agnesd.sock'),
      processIdentity: async () => ({ state: 'alive' as const, startId: 'cleanup-test' }),
    })
    try {
      await publishDaemonDiscovery(scope, {
        owner: lock.owner,
        socketPath: lock.owner.socketPath,
        profileHash: 'sha256-cleanup',
      })
      await writeFile(scope.discoveryPath, '{malformed')
      await removeDaemonDiscovery(scope, lock.owner.generation)
      await expect(readFile(scope.discoveryPath, 'utf8')).resolves.toBe('{malformed')

      await publishDaemonDiscovery(scope, {
        owner: lock.owner,
        socketPath: lock.owner.socketPath,
        profileHash: 'sha256-cleanup',
        web: {
          url: 'ws://127.0.0.1:43113/',
          origin: 'http://127.0.0.1:4177',
          token: 'b'.repeat(48),
        },
      })
      await makePublic(scope.discoveryPath)
      await removeDaemonDiscovery(scope, lock.owner.generation)
      await expect(readFile(scope.discoveryPath, 'utf8')).resolves.toContain('agnesd-discovery')
      await expect(readFile(scope.webCredentialPath, 'utf8')).resolves.toContain('agnesd-web-credential')
    } finally {
      await lock.release()
    }
  })
})

describe('maintenance target resolution', () => {
  it('addresses an explicit data directory without parsing an unrelated malformed profile', async () => {
    const home = await root('agnes-control-home-')
    const dataDir = await root('agnes-control-data-')
    await mkdir(join(home, 'profiles', 'local-dev'), { recursive: true })
    await writeFile(join(home, 'profiles', 'local-dev', 'profile.yaml'), 'broken: [yaml')
    const status = async () => ({ running: false })
    const output: string[] = []
    await expect(
      runDaemonControl(
        { command: 'status', profile: 'local-dev', dataDir },
        { env: { AGH_HOME: home }, status, write: (text) => output.push(text) },
      ),
    ).resolves.toBe(1)
    expect(output).toEqual(['{"running":false}\n'])
  })

  it('refuses maintenance for a profile or home that conflicts with a live discovery record', async () => {
    const home = await root('agnes-control-scope-home-')
    const otherDataDir = await root('agnes-control-scope-other-data-')
    const dataDir = await root('agnes-control-scope-data-')
    const processIdentity = async () => ({ state: 'alive' as const, startId: 'control-scope-test' })
    const ownerLock = await acquireOwnerLock(await canonicalPath(home), {
      socketPath: join(dataDir, 'daemon', 'agnesd.sock'),
      processIdentity,
    })
    try {
      const selected = await resolveDaemonScope({ home, profile: 'local-dev', dataDir })
      await publishDaemonDiscovery(selected, {
        owner: ownerLock.owner,
        socketPath: ownerLock.owner.socketPath,
        profileHash: 'sha256-control-scope',
      })
      const stop = vi.fn(async () => 'stopped' as const)
      const status = vi.fn(async () => ({ running: true, owner: ownerLock.owner }))
      await expect(
        runDaemonControl(
          { command: 'stop', home, profile: 'enterprise', dataDir },
          { stop, processIdentity },
        ),
      ).rejects.toThrow(/discovery does not match/)
      await expect(
        runDaemonControl(
          { command: 'status', home, profile: 'local-dev', dataDir: otherDataDir },
          { status, processIdentity },
        ),
      ).rejects.toThrow(/discovery does not match/)
      expect(stop).not.toHaveBeenCalled()
      expect(status).not.toHaveBeenCalled()
    } finally {
      await ownerLock.release()
    }
  })
})

import { execFileSync } from 'node:child_process'
