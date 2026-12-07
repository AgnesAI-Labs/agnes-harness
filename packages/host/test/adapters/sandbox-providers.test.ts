import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultLoopPlugin, sandboxWorkspaceProbe, toolPolicyPlugin } from '@agnes/base'
import { loadPreset } from '@agnes/code'
import { Context } from '@agnes/cordis'
import {
  LOCAL_SANDBOX_PROVIDER_ID,
  type SandboxEnforcement,
  type SandboxExecutionLease,
  type SandboxExecutionPolicy,
  type SandboxProvider,
  type SandboxProviderConfig,
  sandboxKind,
  sandboxUnavailable,
} from '@agnes/extension-api'
import { createExec, createPolicyExec } from '@agnes/host-infrastructure/adapters/exec'
import { createLocalSandboxProvider } from '@agnes/host-infrastructure/adapters/sandbox-local'
import { createAdminSessionSelection } from '@agnes/host-infrastructure/admin-session-selection'
import { createConfigurationService } from '@agnes/host-infrastructure/configuration'
import {
  WINDOWS_ACL_ENFORCEMENT,
  windowsPartialPolicy,
} from '@agnes/host-infrastructure/windows-acl/execution'
import {
  bindStartupSandboxProvider,
  createSandboxDispatchExec,
  installSandboxProviders,
  readSandboxStartupConfig,
  type SandboxProviderSlot,
} from '@agnes/host-providers/adapters/sandbox-providers'
import type {} from '@agnes/host-providers/assemble/loops'
import { normalizePluginExport } from '@agnes/plugin-runtime/host'
import { afterAll, describe, expect, it } from 'vitest'
import { createTestHost } from '../../testkit/index.js'

const cwd = mkdtempSync(join(tmpdir(), 'agnes-sandbox-provider-'))
const nodeEnv = process.env.ELECTRON_RUN_AS_NODE
  ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE }
  : {}

const policy: SandboxExecutionPolicy = {
  workspaceRoot: cwd,
  digest: 'a'.repeat(64),
  fsRead: { allow: ['/'], deny: [join(cwd, '.git')] },
  fsWrite: { allow: [cwd, join(cwd, 'extra')], deny: [join(cwd, '.git')] },
  network: { mode: 'deny', hosts: [] },
  requiredEnforcement: { level: 'none', scope: [] },
}
const enforcement = { level: 'none' as const, scope: [] }
const binding = { policyDigest: policy.digest, backend: 'none' as const, policy, enforcement }

afterAll(() => rmSync(cwd, { recursive: true, force: true }))

function box(id: string, available = true): SandboxProvider {
  return {
    id,
    version: '1.0.0',
    capabilities: {
      network: false,
      fsWrite: [],
      platform: ['linux'],
      available,
      ...(available ? {} : { unavailableReason: 'missing' }),
    },
    create: () => ({
      id,
      capabilities: {
        network: false,
        fsWrite: [],
        platform: ['linux'],
        available,
        ...(available ? {} : { unavailableReason: 'missing' }),
      },
      exec: async (request) => ({
        code: 0,
        stdout: request.argv.join(' '),
        stderr: '',
        truncated: false,
        timedOut: false,
        enforcement,
      }),
      dispose() {},
    }),
  }
}

describe('sandbox providers', () => {
  it('reads the startup sandbox selection with its options and rejects unknown keys', () => {
    expect(readSandboxStartupConfig(undefined)).toBeUndefined()
    expect(readSandboxStartupConfig({ provider: 'docker', options: { image: 'alpine' } })).toEqual({
      provider: 'docker',
      options: { image: 'alpine' },
    })
    expect(() => readSandboxStartupConfig({ provider: 'docker', options: { image: 42 } })).toThrow(
      /mapping of strings/,
    )
    expect(() => readSandboxStartupConfig({ image: 'alpine' })).toThrow(/sandbox\.image/)
    expect(() => readSandboxStartupConfig({ provider: 'Docker' })).toThrow(/provider id/)
  })

  it('freezes a copy of the Windows write boundary and refuses an altered one', () => {
    const boundary = {
      contract: 'windows-write-restricted-v1',
      fileWrite: 'acl-partial',
      fileRead: 'unrestricted',
      network: 'unrestricted',
      processTree: 'job-object',
    } as const
    const withBoundary = (id: string, value: unknown): SandboxProvider => {
      const base = box(id)
      const capabilities = {
        ...base.capabilities,
        platform: ['win32'],
        enforcement: { level: 'partial', scope: ['process'], boundary: value },
      } as SandboxProvider['capabilities']
      return { ...base, capabilities, probe: () => capabilities }
    }
    const root = new Context()
    const registry = installSandboxProviders(root)
    root.providers.registerHost(sandboxKind, '@agnes/host', withBoundary('boxed', { ...boundary }))
    const entry = registry.catalog().find((one) => one.id === 'boxed')
    expect(entry?.capabilities.enforcement).toEqual({ level: 'partial', scope: ['process'], boundary })
    expect(Object.isFrozen(entry?.capabilities.enforcement?.boundary)).toBe(true)
    expect(() =>
      root.providers.registerHost(
        sandboxKind,
        '@agnes/host',
        withBoundary('forged', { ...boundary, fileRead: 'denied' }),
      ),
    ).toThrow(/invalid sandbox provider/)
  })

  it('catalogs the local provider and refuses a second id until restart', async () => {
    const root = new Context()
    const registry = installSandboxProviders(root)
    root.providers.registerHost(
      sandboxKind,
      '@agnes/host',
      createLocalSandboxProvider(createExec(), process.platform),
    )
    root.providers.registerHost(sandboxKind, '@agnes/host', box('box'))
    expect(registry.catalog().map((entry) => entry.id)).toEqual(['box', LOCAL_SANDBOX_PROVIDER_ID])
    expect(registry.catalog().every((entry) => entry.restartRequired)).toBe(true)
    expect(
      registry.catalog().find((entry) => entry.id === LOCAL_SANDBOX_PROVIDER_ID)?.capabilities,
    ).toMatchObject({
      network: true,
      fsWrite: [],
      available: true,
    })
    expect(() => root.providers.registerHost(sandboxKind, '@agnes/host', box('box'))).toThrow(
      /duplicate sandbox provider/,
    )
    const selected = await registry.select(LOCAL_SANDBOX_PROVIDER_ID, { workspaceRoot: cwd })
    expect(selected.id).toBe(LOCAL_SANDBOX_PROVIDER_ID)
    expect(await registry.select(LOCAL_SANDBOX_PROVIDER_ID, { workspaceRoot: cwd })).toBe(selected)
    expect(await registry.select(LOCAL_SANDBOX_PROVIDER_ID, { workspaceRoot: join(cwd, 'other') })).not.toBe(
      selected,
    )
    await expect(registry.select('box')).rejects.toThrow(/requires a restart/)
    await expect(registry.select('missing')).rejects.toThrow(/requires a restart/)
  })

  it.each([
    ['darwin', 'deny', true, '1:false'],
    ['darwin', 'allow', true, ':'],
    ['darwin', 'deny', false, ':'],
    ['linux', 'deny', true, ':'],
  ] as const)('sets .NET defaults for %s network=%s confined=%s', async (os, mode, confined, expected) => {
    const instance = await createLocalSandboxProvider(createExec(), os).create({ workspaceRoot: cwd })
    const actual: SandboxEnforcement = confined
      ? { level: 'full', scope: ['file', 'network', 'process'] }
      : enforcement
    const request = {
      cwd,
      policy: { ...policy, network: { mode, hosts: [] }, requiredEnforcement: actual },
      enforcement: actual,
      argv: [
        process.execPath,
        '-e',
        'console.log([process.env.DOTNET_PROCESSOR_COUNT, process.env.UseSharedCompilation].join(":"))',
      ],
      env: nodeEnv,
    }
    try {
      const result = await instance.exec(request)
      expect(result.stdout.trim()).toBe(expected)
      const explicit = await instance.exec({
        ...request,
        env: { ...nodeEnv, DOTNET_PROCESSOR_COUNT: '4', UseSharedCompilation: 'true' },
      })
      expect(explicit.stdout.trim()).toBe('4:true')
    } finally {
      await instance.dispose()
    }
  })

  it('runs a local command and stops it when the signal aborts', async () => {
    const exec = createExec({ detached: false })
    const preaborted = new AbortController()
    preaborted.abort(new Error('Stopped before create'))
    expect(() => createLocalSandboxProvider(exec, process.platform).create({}, preaborted.signal)).toThrow(
      'Stopped before create',
    )
    const instance = await createLocalSandboxProvider(exec, process.platform, { ownProcesses: true }).create(
      {},
    )
    const ok = await instance.exec({
      argv: [process.execPath, '-e', 'process.stdout.write("ok")'],
      cwd,
      policy,
      enforcement,
      env: nodeEnv,
    })
    expect(ok).toMatchObject({ code: 0, stdout: 'ok', timedOut: false })
    await expect(
      instance.exec({
        argv: [process.execPath, '-e', 'process.stdout.write("no")'],
        cwd,
        policy,
        enforcement,
        network: true,
      }),
    ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    const signal = new AbortController()
    const pending = instance.exec({
      argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      cwd,
      policy,
      enforcement,
      env: nodeEnv,
      signal: signal.signal,
      limits: { timeoutMs: 10_000 },
    })
    signal.abort()
    const stopped = await pending
    expect(stopped.signal).toBe('SIGKILL')
    await instance.dispose()
    const late = new AbortController()
    let closed = false
    const opening = await createLocalSandboxProvider(
      {
        ...exec,
        async openProcess() {
          late.abort(new Error('cancelled during open'))
          return {
            enforcement,
            exited: Promise.resolve({ code: 0 }),
            onOutput: () => () => {},
            write: async () => {},
            resize: async () => {},
            signal: async () => {},
            close: async () => {
              closed = true
            },
          }
        },
      },
      process.platform,
    ).create({ workspaceRoot: cwd })
    await expect(
      opening.openProcess!({ argv: ['fixture'], cwd, policy, enforcement, signal: late.signal }),
    ).rejects.toThrow('cancelled during open')
    expect(closed).toBe(true)
    await opening.dispose()
  })

  it('refuses a configured provider when nothing has registered one', async () => {
    await expect(
      bindStartupSandboxProvider({}, { sandbox: { provider: 'docker' } }, cwd, undefined),
    ).rejects.toThrow(/not registered/)
    await expect(bindStartupSandboxProvider({}, undefined, cwd, undefined)).resolves.toBe(
      LOCAL_SANDBOX_PROVIDER_ID,
    )
    await expect(
      bindStartupSandboxProvider({}, { sandbox: { provider: 'docker' } }, cwd, 'remote-test'),
    ).rejects.toThrow(/remote workspace/)
    await expect(
      bindStartupSandboxProvider({}, { sandbox: { provider: 'remote-test' } }, cwd, 'remote-test'),
    ).resolves.toBe('remote-test')
  })

  it('does not fall back to the local spawner when the selected provider is unavailable', async () => {
    const local = createExec({ detached: false })
    let localRan = false
    const wrapped = {
      run: async (...args: Parameters<typeof local.run>) => {
        localRan = true
        return local.run(...args)
      },
      killAll: () => local.killAll(),
    }
    const slot: SandboxProviderSlot = {}
    const root = new Context()
    slot.registry = installSandboxProviders(root)
    root.providers.registerHost(sandboxKind, '@agnes/host', box('box', false))
    const id = await bindStartupSandboxProvider(slot, { sandbox: { provider: 'box' } }, cwd, undefined)
    expect(id).toBe('box')
    const dispatch = createSandboxDispatchExec(wrapped, slot)
    await expect(dispatch.run(['echo', 'hi'], { cwd })).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    await expect(
      dispatch.openProcess!(['bash'], { cwd, sandbox: binding, pty: { columns: 80, rows: 24 } }),
    ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    expect(localRan).toBe(false)
    expect(sandboxUnavailable('missing').code).toBe('SANDBOX_UNAVAILABLE')
  })

  it('forwards authorized roots, network policy, options and enforcement through every provider entry', async () => {
    const root = new Context()
    const registry = installSandboxProviders(root)
    const seen: unknown[] = []
    let resolveExit!: (exit: { code: number }) => void
    const exited = new Promise<{ code: number }>((resolve) => {
      resolveExit = resolve
    })
    const provider = box('box')
    root.providers.registerHost(sandboxKind, '@agnes/host', {
      ...provider,
      capabilities: { ...provider.capabilities, enforcement },
      create(config) {
        seen.push(config)
        return {
          ...(provider.create(config) as import('@agnes/extension-api').SandboxProviderInstance),
          capabilities: { ...provider.capabilities, enforcement },
          async openProcess(request) {
            seen.push(request)
            return {
              enforcement,
              exited,
              onOutput: () => () => {},
              write: async () => {},
              resize: async () => {},
              signal: async () => {},
              close: async () => {
                resolveExit({ code: 137 })
              },
            }
          },
          async exec(request) {
            seen.push(request)
            return { code: 0, stdout: 'provider', stderr: '', truncated: false, timedOut: false, enforcement }
          },
        }
      },
    })
    const slot: SandboxProviderSlot = { registry }
    await bindStartupSandboxProvider(
      slot,
      { sandbox: { provider: 'box', options: { image: 'test' } } },
      cwd,
      undefined,
    )
    const dispatch = createSandboxDispatchExec(
      {
        run: async () => {
          throw new Error('local bypass')
        },
        killAll: async () => {},
      },
      slot,
    )
    await expect(dispatch.run(['echo', 'ok'], { cwd, sandbox: binding })).resolves.toMatchObject({
      stdout: 'provider',
    })
    expect(seen[0]).toEqual({ workspaceRoot: cwd, options: { image: 'test' } })
    expect(seen[1]).toMatchObject({
      policy,
      fsWrite: policy.fsWrite.allow.map((path) => ({ path })),
      network: false,
    })
    const openNetwork = { ...policy, network: { mode: 'hosts' as const, hosts: ['example.test'] } }
    await dispatch.run(['echo', 'net'], { cwd, sandbox: { ...binding, policy: openNetwork } })
    expect(seen[2]).toMatchObject({ policy: openNetwork, network: true })
    await expect(
      dispatch.run(['echo'], {
        cwd,
        sandbox: {
          ...binding,
          policy: {
            ...policy,
            requiredEnforcement: { level: 'full', scope: ['file', 'network', 'process'] },
          },
        },
      }),
    ).rejects.toThrow(/required enforcement/)
    const aborted = new AbortController()
    aborted.abort(new Error('cancelled'))
    await expect(dispatch.run(['echo'], { cwd, signal: aborted.signal, sandbox: binding })).rejects.toThrow(
      'cancelled',
    )
    expect(seen.slice(1).map((request) => (request as { argv: string[] }).argv)).toEqual([
      ['echo', 'ok'],
      ['echo', 'net'],
    ])
    const handle = await dispatch.openProcess!(['bash', '-i'], {
      cwd,
      sandbox: binding,
      pty: { columns: 91, rows: 31 },
    })
    expect(seen[3]).toMatchObject({ policy, enforcement, pty: { columns: 91, rows: 31 } })
    await expect(dispatch.openProcess!(['$SHELL_STDIN'], { cwd, sandbox: binding })).rejects.toThrow(
      /configured stdin shells/,
    )
    const loopback = {
      ...binding,
      policy: { ...policy, network: { mode: 'loopback-serve' as const, hosts: [] } },
    }
    await expect(dispatch.run(['echo'], { cwd, sandbox: loopback })).rejects.toThrow(
      'loopback serving requires the local macOS L1 provider',
    )
    await expect(dispatch.openProcess!(['bash'], { cwd, sandbox: loopback })).rejects.toThrow(
      'loopback serving requires the local macOS L1 provider',
    )
    expect(seen).toHaveLength(4)
    await slot.selected!.dispose()
    expect(await handle.exited).toEqual({ code: 137 })
    await expect(dispatch.openProcess!(['bash'], { cwd, sandbox: binding })).rejects.toThrow(/disposed/)
  })

  it('dispatches local execution through the registered public instance', async () => {
    const calls: unknown[] = []
    const provider = createLocalSandboxProvider(
      {
        run: async (argv, options) => {
          calls.push({ argv, options })
          return { code: 0, stdout: 'local-provider', stderr: '', truncated: false, timedOut: false }
        },
        killAll: async () => {},
      },
      process.platform,
    )
    const instance = await provider.create({ workspaceRoot: cwd })
    const dispatch = createSandboxDispatchExec(
      {
        run: async () => {
          throw new Error('bypass')
        },
        killAll: async () => {},
      },
      { selected: instance },
    )
    await expect(dispatch.run(['echo', 'ok'], { cwd, sandbox: binding })).resolves.toMatchObject({
      stdout: 'local-provider',
    })
    const loopback = { ...policy, network: { mode: 'loopback-serve' as const, hosts: [] } }
    const loopbackDispatch = createSandboxDispatchExec(
      { ...createExec(), killAll: async () => {} },
      {
        selected: {
          ...instance,
          async exec(request) {
            expect(request.network).toBe(false)
            expect(request.policy?.network.mode).toBe('loopback-serve')
            return {
              code: 0,
              stdout: 'bound-listener',
              stderr: '',
              truncated: false,
              timedOut: false,
              enforcement,
            }
          },
        },
      },
    )
    await expect(
      loopbackDispatch.run(['echo'], { cwd, sandbox: { ...binding, policy: loopback } }),
    ).resolves.toMatchObject({ stdout: 'bound-listener' })
    expect(calls).toHaveLength(1)
    for (const os of ['linux', 'win32', 'darwin']) {
      const unavailable = await createLocalSandboxProvider(
        {
          run: async () => {
            throw new Error('unexpected unconfined spawn')
          },
          killAll: async () => {},
        },
        os,
      ).create({ workspaceRoot: cwd })
      const actual =
        os === 'darwin'
          ? enforcement
          : { level: 'full' as const, scope: ['file', 'network', 'process'] as const }
      await expect(
        unavailable.exec({ argv: ['echo'], cwd, policy: loopback, enforcement: actual }),
      ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
      await unavailable.dispose()
    }
    await expect(instance.exec({ argv: ['echo'], cwd })).rejects.toThrow(/bound execution policy/)
    const peerRoot = join(cwd, 'peer')
    const peer = await provider.create({ workspaceRoot: peerRoot })
    await instance.dispose()
    await expect(instance.exec({ argv: ['echo'], cwd, policy, enforcement })).rejects.toThrow(/disposed/)
    await expect(
      peer.exec({
        argv: ['echo'],
        cwd: peerRoot,
        policy: { ...policy, workspaceRoot: peerRoot },
        enforcement,
      }),
    ).resolves.toMatchObject({ stdout: 'local-provider' })
    await peer.dispose()
  })

  it('refuses an unavailable required sandbox at the real Host workspace boundary and permits the explicit override', async () => {
    const dataDir = mkdtempSync(join(cwd, 'host-'))
    const selected = ['standard', 'confined']
    const testHost = await createTestHost({
      dataDir,
      disableSessionTitle: true,
      profileInputs: {
        user: { name: 'local-dev', presets: { default: 'standard', allowed: selected } },
      },
      presets: {
        ...Object.fromEntries(
          ['standard', 'permission-read-only', 'permission-workspace-write', 'permission-full-access'].map(
            (name) => [name, loadPreset(name)],
          ),
        ),
        confined: {
          name: 'confined',
          extends: 'standard',
          sandbox: { level: 'L1', on_unavailable: 'allow-if-unimplemented' },
        },
      },
      packages: {
        '@agnes/base': {
          // The testkit simulates an implemented OS backend on every host OS (its sandboxImplementation
          // says 'implemented'), so the real probe is asked as for one: Linux, whose bwrap then fails.
          sandboxWorkspaceProbe: (input) =>
            sandboxWorkspaceProbe({
              ...input,
              platform: 'linux',
              shell: 'posix',
              probeExec: async () => ({
                code: 127,
                stdout: '',
                stderr: 'missing',
                truncated: false,
                timedOut: false,
              }),
            }),
          plugins: [
            {
              declaration: {
                id: 'loop:agnes.default',
                export: 'defaultLoopPlugin',
                apiRange: '^5.0.0',
                default: true,
                inject: ['loops'],
                provide: [],
                runtime: 'in-process',
              },
              entry: normalizePluginExport(defaultLoopPlugin),
            },
            {
              declaration: {
                id: 'tool-policy:default',
                export: 'toolPolicyPlugin',
                apiRange: '^5.0.0',
                default: true,
                inject: ['providers'],
                provide: [],
                runtime: 'in-process',
              },
              entry: normalizePluginExport(toolPolicyPlugin),
            },
          ],
        },
      },
    })
    try {
      await expect(testHost.host.createSession({ cwd: dataDir })).rejects.toThrow(/L1 sandbox unavailable/)
      await expect(
        testHost.host.createSession({ cwd: dataDir, preset: 'standard', permission: 'read-only' }),
      ).rejects.toThrow(/L1 sandbox unavailable/)
      const full = await testHost.host.createSession({
        cwd: dataDir,
        preset: 'standard',
        permission: 'full-access',
      })
      expect(full.yolo).toBe(true)
      await expect(testHost.host.setSessionPreset(full.key, 'confined')).rejects.toMatchObject({
        code: 'E_PRESET_UNSUPPORTED',
        detail: { reason: 'workspace-sandbox-change' },
      })
      await full.setYolo(false, full.d.actor)
      expect(
        (await full.scan({ type: 'x/core/yolo-switch', order: 'desc', limit: 1 }))[0]?.data,
      ).toMatchObject({ to: false })
      const key = full.key
      await full.close()
      const reopened = await testHost.host.createSession({ key, cwd: dataDir })
      expect(reopened.preset.name).toBe('standard')
      // Turning off a live override returns to the selected full-access baseline.
      expect(reopened.yolo).toBe(true)
      await reopened.close()
      const configuration = createConfigurationService({
        home: dataDir,
        profile: 'local-dev',
        profileDir: join(dataDir, 'profiles', 'local-dev'),
      })
      const admin = createAdminSessionSelection(
        {
          presets: async () => testHost.host.profile.presets.allowed,
          loops: async () => testHost.host.kernel.loops.catalog(),
          modelAdapters: async () => testHost.host.modelAdapterCatalog(),
          models: async () => [],
        },
        configuration,
      )
      const saved = await admin.saveDefaults({
        revision: 0,
        defaults: { preset: 'standard', permission: 'full-access' },
      })
      const fromAdmin = await testHost.host.createSession({ key: 'admin-selected', cwd: dataDir })
      expect(fromAdmin.preset.name).toBe('standard')
      await fromAdmin.close()
      await admin.saveDefaults({
        revision: saved.revision,
        defaults: { preset: 'standard', permission: 'read-only' },
      })
      const retained = await testHost.host.createSession({ key: 'admin-selected', cwd: dataDir })
      expect(retained.preset.name).toBe('standard')
      await retained.close()
      await expect(testHost.host.createSession({ key: 'admin-new', cwd: dataDir })).rejects.toThrow(
        /L1 sandbox unavailable/,
      )
    } finally {
      await testHost.host.close()
    }
  })

  it('keeps the policy gate closed for the local backend and open for an external provider', async () => {
    const calls: string[][] = []
    const inner = {
      async run(argv: string[]) {
        calls.push(argv)
        return { code: 0, stdout: '', stderr: '', truncated: false, timedOut: false }
      },
      async killAll() {},
    }
    const digest = 'a'.repeat(64)
    const run = createPolicyExec(inner, {
      boundDigest: () => digest,
      state: () => ({ backend: 'none', onUnavailable: 'deny' }),
      authorizeCwd: async (path) => path,
    })
    await expect(run(['echo'], { cwd, sandbox: { policyDigest: digest, backend: 'none' } })).rejects.toThrow(
      /SANDBOX_UNAVAILABLE/,
    )
    await run(['echo'], { cwd, sandbox: { policyDigest: digest, backend: 'none', provider: 'box' } })
    expect(calls).toEqual([['echo']])
  })
})

describe('Windows write-restricted dispatch', () => {
  const lease = (id: string): SandboxExecutionLease => ({
    id,
    contract: 'windows-write-restricted-v1',
    policyDigest: policy.digest,
    rootIdentity: { volumeId: 'v', fileId: 'f' },
    mode: 'workspace-write',
    tempRoot: join(cwd, 'temp'),
  })
  /** A stand-in for the local provider that records instance configs and every execution. */
  function recordingLocal(
    reported: (request: { enforcement?: SandboxEnforcement }) => SandboxEnforcement | undefined,
  ) {
    const configs: SandboxProviderConfig[] = []
    const runs: unknown[] = []
    const disposed: Array<string | null> = []
    const provider: SandboxProvider = {
      ...box(LOCAL_SANDBOX_PROVIDER_ID),
      create: (config) => {
        configs.push(config)
        return {
          id: LOCAL_SANDBOX_PROVIDER_ID,
          capabilities: box(LOCAL_SANDBOX_PROVIDER_ID).capabilities,
          exec: async (request) => {
            runs.push(request)
            const enforcement = reported(request)
            return {
              code: 0,
              stdout: '',
              stderr: '',
              truncated: false,
              timedOut: false,
              ...(enforcement ? { enforcement } : {}),
            } as never
          },
          dispose() {
            disposed.push(config.executionLease?.id ?? null)
          },
        }
      },
    }
    return { provider, configs, runs, disposed }
  }
  async function dispatchWithRegistry(provider: SandboxProvider, id = LOCAL_SANDBOX_PROVIDER_ID) {
    const root = new Context()
    const registry = installSandboxProviders(root)
    root.providers.registerHost(sandboxKind, '@agnes/host', provider)
    const slot: SandboxProviderSlot = { registry }
    slot.selected = await registry.select(id, { workspaceRoot: cwd })
    return {
      registry,
      dispatch: createSandboxDispatchExec({ run: async () => ({}) as never, killAll: async () => {} }, slot),
    }
  }
  const dispatchFor = async (provider: SandboxProvider, id = LOCAL_SANDBOX_PROVIDER_ID) =>
    (await dispatchWithRegistry(provider, id)).dispatch
  const windowsBinding = (value: SandboxExecutionLease | undefined, extra: object = {}) => ({
    policyDigest: policy.digest,
    backend: 'windows-acl' as const,
    policy: windowsPartialPolicy(cwd, policy.digest, value ?? lease('none')),
    enforcement: WINDOWS_ACL_ENFORCEMENT,
    ...(value ? { lease: value } : {}),
    ...extra,
  })

  it('runs each lease on its own local instance', async () => {
    const local = recordingLocal((request) => request.enforcement)
    const dispatch = await dispatchFor(local.provider)
    const [a, b] = [lease('lease-a'), lease('lease-b')]
    await dispatch.run(['node'], { cwd, sandbox: windowsBinding(a) })
    await dispatch.run(['node'], { cwd, sandbox: windowsBinding(a) })
    await dispatch.run(['node'], { cwd, sandbox: windowsBinding(b) })
    await dispatch.run(['node'], {
      cwd,
      sandbox: windowsBinding({ ...a, rootIdentity: { volumeId: 'v', fileId: 'g' } }),
    })
    expect(local.configs.map((config) => config.executionLease?.id ?? null)).toEqual([
      null,
      'lease-a',
      'lease-b',
      'lease-a',
    ])
    expect(local.runs).toHaveLength(4)
  })

  it('disposes only the instance of a released lease, and never one twice', async () => {
    const local = recordingLocal((request) => request.enforcement)
    const { registry, dispatch } = await dispatchWithRegistry(local.provider)
    const [a, b] = [lease('lease-a'), lease('lease-b')]
    await dispatch.run(['node'], { cwd, sandbox: windowsBinding(a) })
    await dispatch.run(['node'], { cwd, sandbox: windowsBinding(b) })
    await expect(registry.releaseLease('lease-a')).resolves.toBe(true)
    expect(local.disposed).toEqual(['lease-a'])
    await expect(registry.releaseLease('lease-a')).resolves.toBe(false)
    await expect(registry.releaseLease('never-used')).resolves.toBe(false)
    // B keeps its instance; a command under A again would need a new instance, not the disposed one.
    await dispatch.run(['node'], { cwd, sandbox: windowsBinding(b) })
    expect(local.configs.filter((config) => config.executionLease?.id === 'lease-b')).toHaveLength(1)
    expect(local.disposed).toEqual(['lease-a'])
  })

  it('refuses a missing lease, a named provider and a result without the exact boundary', async () => {
    const local = recordingLocal(() => ({ level: 'partial', scope: ['file'] }))
    const dispatch = await dispatchFor(local.provider)
    await expect(dispatch.run(['node'], { cwd, sandbox: windowsBinding(undefined) })).rejects.toMatchObject({
      code: 'SANDBOX_UNAVAILABLE',
    })
    await expect(
      dispatch.run(['node'], { cwd, sandbox: windowsBinding(lease('a'), { provider: 'box' }) }),
    ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    expect(local.runs).toHaveLength(0)
    await expect(dispatch.run(['node'], { cwd, sandbox: windowsBinding(lease('a')) })).rejects.toThrow(
      /did not report the required enforcement/,
    )
  })

  it('never takes the local ACL path for another provider', async () => {
    let ran = false
    const remote = box('box')
    // Even a provider that claims the exact boundary is not the Host's own local provider.
    const capabilities = { ...remote.capabilities, enforcement: WINDOWS_ACL_ENFORCEMENT }
    const provider: SandboxProvider = {
      ...remote,
      capabilities,
      probe: () => capabilities,
      create: (config, signal) => {
        const instance = remote.create(config, signal) as Awaited<ReturnType<SandboxProvider['create']>>
        return {
          ...instance,
          capabilities,
          exec: async (request) => {
            ran = true
            return instance.exec(request)
          },
        }
      },
    }
    const dispatch = await dispatchFor(provider, 'box')
    await expect(dispatch.run(['node'], { cwd, sandbox: windowsBinding(lease('a')) })).rejects.toMatchObject({
      code: 'SANDBOX_UNAVAILABLE',
    })
    expect(ran).toBe(false)
  })

  it('keeps refusing the partial contract to a call that requires full enforcement', async () => {
    const local = recordingLocal((request) => request.enforcement)
    const dispatch = await dispatchFor(local.provider)
    const full = {
      ...windowsBinding(lease('a')),
      policy: {
        ...windowsPartialPolicy(cwd, policy.digest, lease('a')),
        requiredEnforcement: { level: 'full' as const, scope: ['file', 'network', 'process'] as const },
      },
    }
    await expect(dispatch.run(['node'], { cwd, sandbox: full as never })).rejects.toThrow(
      /cannot supply the required enforcement/,
    )
    expect(local.runs).toHaveLength(0)
  })
})

it('preserves explicit finite stdin across provider dispatch and the local instance', async () => {
  const seen: unknown[] = []
  const provider = createLocalSandboxProvider(
    {
      run: async () => {
        throw new Error('unexpected finite exec')
      },
      killAll: async () => {},
      openProcess: async (_argv, opts) => {
        seen.push(opts)
        return {
          enforcement,
          exited: Promise.resolve({ code: 0 }),
          onOutput: () => () => {},
          write: async () => {},
          resize: async () => {},
          signal: async () => {},
          close: async () => {},
        }
      },
    },
    process.platform,
  )
  const instance = await provider.create({ workspaceRoot: cwd })
  const dispatch = createSandboxDispatchExec(createExec(), { selected: instance })
  try {
    await dispatch.openProcess!(['finite'], { cwd, sandbox: binding, stdin: '' })
    expect(seen[0]).toMatchObject({ stdin: '' })
    await dispatch.openProcess!(['interactive'], { cwd, sandbox: binding })
    expect(seen[1]).not.toHaveProperty('stdin')
  } finally {
    await instance.dispose()
  }
})
