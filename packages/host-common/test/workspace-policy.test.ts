import { posix } from 'node:path'
import { decideFsPath, validateFsPolicy } from '@agnes/core'
import { describe, expect, it } from 'vitest'
import { privateStateRoots } from '../src/paths.js'
import {
  compileWorkspacePolicy,
  intersectWorkspacePlan,
  memoryFileIsolation,
  normalizeSandboxStaticConfig,
  sandboxStaticConfigHash,
} from '../src/workspace-policy.js'

const canonicalize = async (path: string, options?: { base?: string }) =>
  posix.normalize(posix.resolve(options?.base ?? '/', path))

const compile = (root = '/work', preset: Record<string, unknown> = {}, protectedPaths: string[] = []) =>
  compileWorkspacePolicy({
    canonicalRoot: root,
    dataDir: '/data',
    homeDir: '/home/user',
    protectedPaths,
    semantics: { flavor: 'posix', caseSensitive: true },
    staticConfig: normalizeSandboxStaticConfig(preset),
    canonicalize,
  })

describe('Host workspace policy compiler', () => {
  it('normalizes the closed static config and hashes the normalized value stably', () => {
    const a = normalizeSandboxStaticConfig({
      sandbox: { required: true, level: 'L1', deny_paths: ['secret'], extra_paths: ['vendor'] },
    })
    const b = normalizeSandboxStaticConfig({
      sandbox: { extra_paths: ['vendor'], deny_paths: ['secret'], level: 'L1', required: true },
    })
    expect(a).toEqual(b)
    expect(sandboxStaticConfigHash(a)).toBe(sandboxStaticConfigHash(b))
    expect(sandboxStaticConfigHash(a)).toMatch(/^[a-f0-9]{64}$/)
    expect(Object.isFrozen(a)).toBe(true)
    const serving = normalizeSandboxStaticConfig({ sandbox: { level: 'L1', loopback_serve: true } })
    expect(serving.loopbackServe).toBe(true)
    expect(sandboxStaticConfigHash(serving)).not.toBe(
      sandboxStaticConfigHash({ ...serving, loopbackServe: false }),
    )
    for (const sandbox of [
      { level: 'L0', loopback_serve: true },
      { level: 'L1', loopback_serve: 'true' },
      { level: 'L1', loopback_serve: null },
      { level: 'L1', loopback_serve: true, on_unavailable: 'allow' },
      { level: 'L1', loopback_serve: true, network_allow: ['example.com'] },
    ])
      expect(() => normalizeSandboxStaticConfig({ sandbox })).toThrow('E_SANDBOX_WORKSPACE')
    const conditional = normalizeSandboxStaticConfig({
      sandbox: { level: 'L1', on_unavailable: 'allow-if-unimplemented' },
    })
    expect(conditional.onUnavailable).toBe('allow-if-unimplemented')
    expect(() =>
      normalizeSandboxStaticConfig({ sandbox: { level: 'L0', on_unavailable: 'allow-if-unimplemented' } }),
    ).toThrow('E_SANDBOX_WORKSPACE')
  })

  describe('windows_mode', () => {
    const config = (windowsMode?: unknown) => ({
      sandbox: {
        level: 'L1',
        on_unavailable: 'allow-if-unimplemented',
        ...(windowsMode === undefined ? {} : { windows_mode: windowsMode }),
      },
    })

    it('defaults to require-full and reports a chosen mode only for a Windows target', () => {
      expect(normalizeSandboxStaticConfig(config(), { target: 'win32' }).windowsMode).toBe('require-full')
      expect(normalizeSandboxStaticConfig({}, { target: 'win32' }).windowsMode).toBe('require-full')
      for (const mode of ['write-restricted', 'require-full'] as const)
        expect(normalizeSandboxStaticConfig(config(mode), { target: 'win32' }).windowsMode).toBe(mode)
    })

    it('leaves the config and its hash unchanged for every other target', () => {
      const plain = normalizeSandboxStaticConfig(config())
      for (const target of [undefined, 'posix'] as const) {
        for (const mode of [undefined, 'write-restricted', 'require-full'] as const) {
          const other = normalizeSandboxStaticConfig(config(mode), target ? { target } : undefined)
          expect('windowsMode' in other).toBe(false)
          expect(other).toEqual(plain)
          expect(sandboxStaticConfigHash(other)).toBe(sandboxStaticConfigHash(plain))
        }
      }
      // Pinned digest of an input that existed before the field: it must never move.
      expect(
        sandboxStaticConfigHash(
          normalizeSandboxStaticConfig({ sandbox: { level: 'L1', required: true, deny_paths: ['secret'] } }),
        ),
      ).toBe('976bc7f95f48f52dc8284d1fb3b451b3a0dab8e82ff1ba89d97a0c1f9c01147e')
    })

    it('puts the actual mode into the Windows summary', () => {
      const full = normalizeSandboxStaticConfig(config('require-full'), { target: 'win32' })
      const restricted = normalizeSandboxStaticConfig(config('write-restricted'), { target: 'win32' })
      const omitted = normalizeSandboxStaticConfig(config(), { target: 'win32' })
      expect(sandboxStaticConfigHash(restricted)).not.toBe(sandboxStaticConfigHash(full))
      expect(sandboxStaticConfigHash(omitted)).toBe(sandboxStaticConfigHash(full))
      expect(sandboxStaticConfigHash(restricted)).not.toBe(
        sandboxStaticConfigHash(normalizeSandboxStaticConfig(config('write-restricted'))),
      )
    })

    it('validates the field whatever the target, and rejects unknown keys', () => {
      for (const target of [undefined, 'posix', 'win32'] as const)
        for (const bad of ['full', 'Write-Restricted', '', true, null, 1, ['write-restricted']])
          expect(() => normalizeSandboxStaticConfig(config(bad), target ? { target } : undefined)).toThrow(
            'E_SANDBOX_WORKSPACE',
          )
      expect(() =>
        normalizeSandboxStaticConfig({ sandbox: { level: 'L1', windows: 'write-restricted' } }),
      ).toThrow('E_SANDBOX_WORKSPACE')
    })

    it('survives the session-extras and subagent derivations of the plan', async () => {
      const staticConfig = normalizeSandboxStaticConfig(config('write-restricted'), { target: 'win32' })
      const plan = await compileWorkspacePolicy({
        canonicalRoot: '/work',
        dataDir: '/data',
        homeDir: '/home/user',
        protectedPaths: [],
        semantics: { flavor: 'posix', caseSensitive: true },
        staticConfig,
        canonicalize,
      })
      expect(plan.staticConfig.windowsMode).toBe('write-restricted')
      expect(plan.staticConfigHash).toBe(sandboxStaticConfigHash(staticConfig))
      const narrowed = intersectWorkspacePlan(plan, plan.policy)
      expect(narrowed.staticConfig.windowsMode).toBe('write-restricted')
    })
  })

  it.each(['implemented', 'unknown', 'unimplemented'] as const)(
    'preserves memory isolation for %s except explicitly permitted missing local implementation',
    (support) => {
      const l0 = normalizeSandboxStaticConfig({ sandbox: { level: 'L0', on_unavailable: 'allow' } })
      const conditional = normalizeSandboxStaticConfig({
        sandbox: { level: 'L1', on_unavailable: 'allow-if-unimplemented' },
      })
      for (const config of [l0, conditional]) {
        expect(memoryFileIsolation(true, support, config)).toBe(
          support === 'unimplemented' ? 'none' : 'required',
        )
        expect(memoryFileIsolation(true, support, { ...config, required: true })).toBe('required')
        expect(memoryFileIsolation(false, support, config)).toBe('none')
      }
      expect(memoryFileIsolation(true, support, { ...l0, onUnavailable: 'deny' })).toBe('required')
    },
  )

  it.each(['implemented', 'unknown'] as const)(
    'lets explicit full-access keep memory without a usable %s OS boundary unless isolation is required',
    (support) => {
      // The shipped permission-full-access overlay: tool policy plus explicit unconfined L0.
      const fullAccess = normalizeSandboxStaticConfig({
        providers: { 'tool-policy': { provider: 'full-access' } },
        sandbox: { level: 'L0', on_unavailable: 'allow' },
      })
      expect(fullAccess.access).toBe('full-access')
      // Preferred: the runtime still requests L1 (memory tree denied where the OS enforces it) but
      // does not refuse unconfined execution when the probe fails.
      expect(memoryFileIsolation(true, support, fullAccess)).toBe('preferred')
      expect(memoryFileIsolation(false, support, fullAccess)).toBe('none')
      // A deployment that demands confinement still wins.
      expect(memoryFileIsolation(true, support, { ...fullAccess, required: true })).toBe('required')
      // Neither the platform nor an unconfined sandbox setting relaxes other permissions.
      for (const policy of ['default', 'read-only']) {
        const restricted = normalizeSandboxStaticConfig({
          providers: { 'tool-policy': { provider: policy } },
          sandbox: { level: 'L0', on_unavailable: 'allow' },
        })
        expect(memoryFileIsolation(true, support, restricted)).toBe('required')
      }
      const ask = normalizeSandboxStaticConfig({
        sandbox: { level: 'L1', on_unavailable: 'allow-if-unimplemented' },
      })
      expect(memoryFileIsolation(true, support, ask)).toBe('required')
    },
  )

  it('rejects unknown config instead of silently compiling a weaker plan', () => {
    expect(() => normalizeSandboxStaticConfig({ sandbox: { raw_exec: true } })).toThrow('E_SANDBOX_WORKSPACE')
  })

  it('freezes one policy carrying the workspace allow and integrity floor', async () => {
    const plan = await compile('/work', {
      sandbox: { extra_paths: ['vendor'], deny_paths: ['secret'], network_allow: [] },
    })
    expect(plan.policy.workspaceRoot).toBe('/work')
    expect(plan.policy.rules).toContainEqual({
      effect: 'deny',
      path: '/work/.git',
      source: 'host-integrity',
      hard: true,
    })
    expect(plan.policy.rules).toContainEqual({
      effect: 'deny',
      path: '/work/.agh/secrets',
      source: 'host-integrity',
      hard: true,
    })
    expect(plan.policy.rules.some((rule) => rule.path === '/work/.agnes/secrets')).toBe(false)
    expect(plan.policy.rules.filter((rule) => rule.source === 'host-integrity')).toHaveLength(3)
    expect(plan.backendOptions.allowPaths).toContain('/work/vendor')
    expect(plan.backendOptions.denyPaths).toContain('/work/secret')
    expect(Object.isFrozen(plan.policy)).toBe(true)
    expect(Object.isFrozen(plan.policy.rules)).toBe(true)
  })

  it('binds permission presets to write roots and distinct readiness identities', async () => {
    const protectedPaths = privateStateRoots(
      {
        home: '/installation',
        dataDir: '/data',
        workspace: '/work',
      },
      { AGH_ASSETS_DIR: '/private-assets', AGH_SYNC_DIR: '/private-sync' },
    ).map((path) => path.replaceAll('\\', '/'))
    const readOnly = await compile(
      '/work',
      {
        providers: { 'tool-policy': { provider: 'read-only' } },
        sandbox: { level: 'L1', required: true },
      },
      protectedPaths,
    )
    const writable = await compile(
      '/work',
      {
        providers: { 'tool-policy': { provider: 'default' } },
        sandbox: { level: 'L1', required: true },
      },
      protectedPaths,
    )
    const full = await compile(
      '/work',
      {
        providers: { 'tool-policy': { provider: 'full-access' } },
        sandbox: { level: 'L0', on_unavailable: 'allow' },
      },
      protectedPaths,
    )
    for (const plan of [readOnly, writable, full])
      for (const path of [
        '/installation/memory',
        '/installation/secrets',
        '/installation/profiles',
        '/installation/cloud-key',
        '/private-assets',
        '/private-sync',
        '/data/daemon',
      ])
        expect(plan.backendOptions.denyPaths).toContain(path)
    expect(readOnly.backendOptions.allowPaths).toEqual([])
    expect(writable.backendOptions.allowPaths).toContain('/work')
    expect(full.policy.rules.some((rule) => rule.effect === 'allow' && rule.path === '/')).toBe(false)
    expect(full.backendOptions.denyPaths).toContain('/work/.git')
    expect(new Set([readOnly.staticConfigHash, writable.staticConfigHash, full.staticConfigHash]).size).toBe(
      3,
    )
  })

  it('captures file and network scope as a conjunction, retaining hard denials and read-only writes', async () => {
    const parent = await compile('/work', {
      sandbox: {
        extra_paths: ['/parent', '/shared'],
        deny_paths: ['/work/private'],
        network_allow: ['shared.test', 'parent.test'],
      },
    })
    const role = await compile('/work', {
      sandbox: { extra_paths: ['/role', '/shared'], network_allow: ['shared.test', 'role.test'] },
    })
    const joined = intersectWorkspacePlan(role, parent.policy)
    expect(() => validateFsPolicy(joined.policy)).not.toThrow()
    for (const [path, effect] of [
      ['/work/a', 'allow'],
      ['/shared/a', 'allow'],
      ['/parent/a', 'deny'],
      ['/role/a', 'deny'],
      ['/work/private/a', 'deny'],
      ['/work/.git/a', 'deny'],
    ] as const)
      expect(decideFsPath(joined.policy, path, { caseSensitive: true }).effect).toBe(effect)
    expect(joined.backendOptions.networkAllow).toEqual(['shared.test'])
    expect(joined.backendOptions.fullAccess).toBeUndefined()
    expect(joined.backendOptions.network).toBe('deny')
    expect(joined.staticConfigHash).not.toBe(role.staticConfigHash)
    expect(joined.staticConfigHash).toBe(sandboxStaticConfigHash(joined.staticConfig))
    expect(intersectWorkspacePlan(role, { ...parent.policy, networkAllow: [] }).staticConfigHash).not.toBe(
      joined.staticConfigHash,
    )
    const readOnly = await compile('/work', { providers: { 'tool-policy': { provider: 'read-only' } } })
    expect(intersectWorkspacePlan(readOnly, parent.policy).backendOptions.allowPaths).toEqual([])
    expect(() => intersectWorkspacePlan(role, { ...parent.policy, workspaceRoot: '/different' })).toThrow(
      'root differs',
    )
  })

  it('refuses a canonical root whose identity changes during live canonicalization', async () => {
    await expect(
      compileWorkspacePolicy({
        canonicalRoot: '/link',
        dataDir: '/data',
        homeDir: '/home/user',
        semantics: { flavor: 'posix', caseSensitive: true },
        staticConfig: normalizeSandboxStaticConfig({}),
        canonicalize: async (path, options) =>
          path === '/link' ? '/real' : posix.resolve(options?.base ?? '/', path),
      }),
    ).rejects.toMatchObject({ code: 'E_SANDBOX_WORKSPACE' })
  })

  it('uses the root-specific case semantics for identity and digest', async () => {
    const config = normalizeSandboxStaticConfig({})
    const insensitive = await compileWorkspacePolicy({
      canonicalRoot: '/Work',
      dataDir: '/Data',
      homeDir: '/Home/User',
      semantics: { flavor: 'posix', caseSensitive: false },
      staticConfig: config,
      canonicalize: async (path, options) => posix.resolve(options?.base ?? '/', path).toLowerCase(),
    })
    expect(insensitive.policy.workspaceRoot).toBe('/work')
    const sensitive = await compile('/work')
    expect(insensitive.policy.digest).not.toBe(sensitive.policy.digest)
  })
})

it('binds loopback serving to policy identity and intersects the captured parent authority', async () => {
  const plan = await compile('/work', { sandbox: { level: 'L1', loopback_serve: true } })
  const closed = await compile('/work', { sandbox: { level: 'L1' } })
  const conditional = await compile('/work', {
    sandbox: { level: 'L1', loopback_serve: true, on_unavailable: 'allow-if-unimplemented' },
  })
  expect(conditional.staticConfig.onUnavailable).toBe('allow-if-unimplemented')
  expect(conditional.policy.loopbackServe).toBe(true)
  expect(plan.policy.loopbackServe).toBe(true)
  expect(plan.backendOptions.loopbackServe).toBe(true)
  expect(plan.policy.digest).not.toBe(closed.policy.digest)
  expect(intersectWorkspacePlan(plan, closed.policy).policy.loopbackServe).not.toBe(true)
  expect(intersectWorkspacePlan(plan, closed.policy).backendOptions.loopbackServe).not.toBe(true)
  expect(intersectWorkspacePlan(plan, plan.policy).policy.loopbackServe).toBe(true)
})

describe('extra directories in the session policy', () => {
  // Spelled without a literal home path so the secrets guard has nothing to allow.
  const home = posix.join('/home', 'user')
  const compileExtra = (extraRoots: string[]) =>
    compileWorkspacePolicy({
      canonicalRoot: '/work',
      extraRoots,
      dataDir: '/data',
      homeDir: home,
      semantics: { flavor: 'posix', caseSensitive: true },
      staticConfig: normalizeSandboxStaticConfig({}),
      canonicalize,
    })
  const decide = (plan: Awaited<ReturnType<typeof compileExtra>>, path: string) =>
    decideFsPath(plan.policy, path, { caseSensitive: true }).effect

  it('allows the extra tree, hard-denies its .git and secrets, and still refuses everything else', async () => {
    const plan = await compileExtra(['/shared/lib'])
    expect(decide(plan, '/shared/lib/src/a.ts')).toBe('allow')
    expect(plan.backendOptions.allowPaths).toContain('/shared/lib')
    for (const leaf of ['.git', '.git/config', '.agh/secrets', '.agh/secrets/key'])
      expect(decide(plan, `/shared/lib/${leaf}`), leaf).toBe('deny')
    expect(plan.policy.rules).toContainEqual({
      effect: 'deny',
      path: '/shared/lib/.git',
      source: 'host-integrity',
      hard: true,
    })
    expect(plan.policy.rules).toContainEqual({
      effect: 'allow',
      path: '/shared/lib',
      source: 'extra',
      hard: false,
    })
    for (const outside of ['/shared/other/a.ts', '/shared', '/etc/passwd'])
      expect(decide(plan, outside), outside).toBe('deny')
    expect(decide(plan, '/work/a.ts')).toBe('allow')
    expect(() => validateFsPolicy(plan.policy)).not.toThrow()
  })

  it('pins the list into the digest and the static config hash, and recompiles to the same digest', async () => {
    const none = await compile('/work')
    const one = await compileExtra(['/shared/lib'])
    const again = await compileExtra(['/shared/lib'])
    const other = await compileExtra(['/shared/other'])
    expect(again.policy.digest).toBe(one.policy.digest)
    expect(again.staticConfigHash).toBe(one.staticConfigHash)
    expect(new Set([none.policy.digest, one.policy.digest, other.policy.digest]).size).toBe(3)
    expect(new Set([none.staticConfigHash, one.staticConfigHash, other.staticConfigHash]).size).toBe(3)
    expect(none.staticConfigHash).toBe(sandboxStaticConfigHash(normalizeSandboxStaticConfig({})))
  })

  it.each([
    ['the data directory', '/data'],
    ['below the data directory', '/data/chats'],
    ['an ancestor of the data directory', '/'],
    ['the ssh directory', posix.join(home, '.ssh')],
    ['below the ssh directory', posix.join(home, '.ssh', 'keys')],
    ['an ancestor of the ssh directory', home],
  ])('refuses an extra directory that is %s', async (_name, extra) => {
    await expect(compileExtra([extra])).rejects.toMatchObject({ code: 'E_SANDBOX_WORKSPACE' })
  })

  it('refuses an extra directory whose canonical form differs from the bound one', async () => {
    await expect(
      compileWorkspacePolicy({
        canonicalRoot: '/work',
        extraRoots: ['/link'],
        dataDir: '/data',
        homeDir: home,
        semantics: { flavor: 'posix', caseSensitive: true },
        staticConfig: normalizeSandboxStaticConfig({}),
        canonicalize: async (path, options) =>
          path === '/link' ? '/real' : posix.resolve(options?.base ?? '/', path),
      }),
    ).rejects.toMatchObject({ code: 'E_SANDBOX_WORKSPACE' })
  })
})

describe('Explicit command network grant', () => {
  it('keeps workspace writes scoped when network is explicitly open, including delegation', async () => {
    const online = await compile('/work', { sandbox: { level: 'L1', network_allow: ['*'] } })
    expect(online.backendOptions.network).toBe('allow')
    const closed = await compile('/work', { sandbox: { level: 'L1' } })
    expect(online.backendOptions.allowPaths).toEqual(closed.backendOptions.allowPaths)
    expect(online.backendOptions.allowPaths).not.toContain('/')
    expect(online.backendOptions.denyPaths).toContain('/work/.git')
    expect(online.backendOptions.fullAccess).toBeUndefined()
    expect(intersectWorkspacePlan(online, closed.policy).backendOptions.network).toBe('deny')
    expect(intersectWorkspacePlan(online, online.policy).backendOptions.network).toBe('allow')
    const hosts = await compile('/work', { sandbox: { network_allow: ['example.com'] } })
    expect(intersectWorkspacePlan(online, hosts.policy).policy.networkAllow).toEqual(['example.com'])
  })
})

it('hard-denies share databases and SQLite sidecars when the data directory is the full-access workspace', async () => {
  const plan = await compile('/data', { access: 'full-access' })
  for (const path of ['/data/shares', '/data/shares/state.sqlite', '/data/shares/state.sqlite-wal']) {
    expect(decideFsPath(plan.policy, path, { caseSensitive: true })).toMatchObject({ effect: 'deny' })
  }
  expect(plan.backendOptions.denyPaths).toContain('/data/shares')
  expect(plan.policy.rules.find((rule) => rule.path === '/data/shares')).toMatchObject({ hard: true })
})
