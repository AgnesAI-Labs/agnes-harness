import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { inspectRemoteCatalog, type McpConnection, type McpServerConfig } from '@agnes/base'
import type { McpServerDefinitionInput } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { confinedPath, nodeLauncherReadPaths } from '../src/mcp-sandbox.js'
import {
  createMcpServerOpener,
  createWorkerMcpServerOpener,
  managedMcpExecutableShape,
  syncManagedMcpExecutableAllowlist,
  verifyManagedMcpExecutable,
} from '../src/mcp-server-opener.js'

const fakeConnection = { id: 'x' } as unknown as McpConnection
const connectMcp = vi.fn(
  async (
    _config: McpServerConfig,
    _deps: unknown,
    _options: { signal: AbortSignal; connectTimeoutMs?: number; validateRedirectUrl?: (url: URL) => void },
  ): Promise<McpConnection> => fakeConnection,
)

vi.mock('@agnes/base', async (original) => ({
  ...(await original<typeof import('@agnes/base')>()),
  connectMcp: (config: McpServerConfig, deps: unknown, options: unknown) =>
    connectMcp(config, deps, options as never),
}))

const stdioDefinition: McpServerDefinitionInput = {
  serverId: 'gh',
  displayName: 'GitHub',
  sandboxProfile: 'off-with-warning',
  transport: { kind: 'stdio', executable: '/usr/local/bin/gh-mcp', args: [] },
  secretBinding: { kind: 'stdio-env', env: { GH_TOKEN: 'secret:gh-token' } },
} as McpServerDefinitionInput

const httpDefinition: McpServerDefinitionInput = {
  serverId: 'remote',
  displayName: 'Remote',
  transport: { kind: 'http', url: 'https://mcp.example.com/mcp' },
  secretBinding: { kind: 'http-bearer', credentialRef: 'secret:remote-token' },
} as McpServerDefinitionInput

describe('createMcpServerOpener', () => {
  it.each([undefined, [], ['ping']])('resolves credentials and filters tools (%j)', async (allow) => {
    connectMcp.mockClear()
    const resolver = vi.fn(async (ref: string) => (ref === 'secret:gh-token' ? 'tok-123' : 'unexpected'))
    const opener = createMcpServerOpener({
      resolver,
      baseEnv: {},
      stdioPolicy: { allowedExecutables: ['/usr/local/bin/gh-mcp'] },
      httpPolicy: {},
    })
    const controller = new AbortController()
    const connection = await opener.connect(
      {
        ...stdioDefinition,
        ...(allow === undefined ? {} : { toolPolicy: { allow } }),
      },
      controller.signal,
    )

    expect(connection).toBe(fakeConnection)
    expect(resolver).toHaveBeenCalledWith('secret:gh-token', controller.signal)
    expect(connectMcp).toHaveBeenCalledOnce()
    const [config, , options] = connectMcp.mock.calls[0] as [
      McpServerConfig,
      unknown,
      { signal: AbortSignal },
    ]
    expect(config).toMatchObject({
      id: 'gh',
      transport: 'stdio',
      cmd: ['/usr/local/bin/gh-mcp'],
      env: { GH_TOKEN: 'tok-123' },
    })
    expect(options.signal).toBe(controller.signal)
    const catalog = await inspectRemoteCatalog(
      {
        ...fakeConnection,
        id: config.id,
        listTools: async () => [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' } }],
      },
      config,
    )
    expect(catalog.tools.map((tool) => tool.name)).toEqual(allow?.length === 0 ? [] : ['ping'])
  })

  it('resolves an http bearer credential into the Authorization header', async () => {
    connectMcp.mockClear()
    const resolver = vi.fn(async () => 'bearer-xyz')
    const opener = createMcpServerOpener({
      resolver,
      baseEnv: {},
      stdioPolicy: { allowedExecutables: [] },
      httpPolicy: {},
    })
    await opener.connect(httpDefinition, new AbortController().signal)

    const [config] = connectMcp.mock.calls[0] as [McpServerConfig, unknown, unknown]
    expect(config).toMatchObject({
      id: 'remote',
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: { authorization: 'Bearer bearer-xyz' },
    })
  })

  it('prepares an opaque effective credential boundary and connects with that exact resolved config', async () => {
    connectMcp.mockClear()
    let credential = 'first-private-token'
    const opener = createMcpServerOpener({
      resolver: async () => credential,
      baseEnv: {},
      stdioPolicy: { allowedExecutables: [] },
      httpPolicy: {},
    })
    const prepare = opener.prepare
    if (!prepare) throw new Error('missing prepared MCP opener')
    const signal = new AbortController().signal
    const first = await prepare(httpDefinition, signal)
    const same = await prepare(structuredClone(httpDefinition), signal)
    expect(first.key).toBe(same.key)
    credential = 'rotated-private-token'
    const rotated = await prepare(httpDefinition, signal)
    expect(rotated.key).not.toBe(first.key)
    expect(rotated.key).not.toContain(credential)
    const moved = await prepare(
      {
        ...httpDefinition,
        transport: { kind: 'http', url: 'https://other.example/mcp' },
      } as McpServerDefinitionInput,
      signal,
    )
    expect(moved.key).not.toBe(rotated.key)
    await first.connect(signal)
    expect(connectMcp.mock.calls[0]?.[0]).toMatchObject({
      headers: { authorization: 'Bearer first-private-token' },
    })
    await rotated.connect(signal)
    expect(connectMcp.mock.calls[1]?.[0]).toMatchObject({
      headers: { authorization: 'Bearer rotated-private-token' },
    })
  })

  it("an OAuth server's pool key holds no token and stays the same when the token changes", async () => {
    connectMcp.mockClear()
    const oauthDefinition = {
      serverId: 'remote',
      displayName: 'Remote',
      transport: { kind: 'http', url: 'https://mcp.example.com/mcp' },
      secretBinding: { kind: 'oauth' },
    } as McpServerDefinitionInput
    let issued = 'at-1'
    const store = {
      read: async () => ({
        version: 2 as const,
        kind: 'oauth' as const,
        epoch: 0,
        rev: issued === 'at-1' ? 1 : 2,
        client: { clientId: 'c', redirectUri: 'http://localhost:1/callback' },
        server: {
          endpoint: 'https://mcp.example.com/mcp',
          authorizationServer: 'https://auth.example.com/',
          tokenEndpoint: 'https://auth.example.com/token',
          resource: 'https://mcp.example.com/mcp',
        },
        tokens: { accessToken: issued, expiresAt: Date.now() + 3_600_000, scope: [] },
        requiredScope: [],
      }),
      update: async () => {
        throw new Error('nothing to write')
      },
    }
    const opener = createMcpServerOpener({
      resolver: async () => 'unused',
      oauthStore: () => store,
      baseEnv: {},
      stdioPolicy: { allowedExecutables: [] },
      httpPolicy: {},
    })
    const prepare = opener.prepare
    if (!prepare) throw new Error('missing prepared MCP opener')
    const signal = new AbortController().signal
    const first = await prepare(oauthDefinition, signal)
    issued = 'at-2'
    const second = await prepare(oauthDefinition, signal)
    expect(second.key).toBe(first.key)
    expect(first.key).not.toMatch(/at-/)
    await first.connect(signal)
    const [config, , options] = connectMcp.mock.calls[0] as [
      McpServerConfig,
      unknown,
      { authorize?: { headers(): Promise<Record<string, string>> } },
    ]
    expect(config.headers).toBeUndefined()
    // The connection asks per request, so it sends whatever the store holds now.
    expect(await options.authorize?.headers()).toEqual({ authorization: `Bearer ${issued}` })
  })

  it('rejects a disallowed stdio executable before ever resolving a credential or connecting', async () => {
    connectMcp.mockClear()
    const resolver = vi.fn(async () => 'tok')
    const opener = createMcpServerOpener({
      resolver,
      baseEnv: {},
      // gh-mcp is not on the allow list.
      stdioPolicy: { allowedExecutables: ['/usr/local/bin/other-mcp'] },
      httpPolicy: {},
    })
    await expect(opener.connect(stdioDefinition, new AbortController().signal)).rejects.toThrow()
    expect(resolver).not.toHaveBeenCalled()
    expect(connectMcp).not.toHaveBeenCalled()
  })

  it('wires validateRedirectUrl to the same httpPolicy, refusing what validateManagedHttpUrl refuses', async () => {
    connectMcp.mockClear()
    const opener = createMcpServerOpener({
      resolver: async () => 'bearer-xyz',
      baseEnv: {},
      stdioPolicy: { allowedExecutables: [] },
      // No loopback allowance: a loopback redirect target must be refused.
      httpPolicy: {},
    })
    await opener.connect(httpDefinition, new AbortController().signal)

    const [, , options] = connectMcp.mock.calls[0] as [
      unknown,
      unknown,
      { validateRedirectUrl?: (url: URL) => void },
    ]
    expect(options.validateRedirectUrl).toBeInstanceOf(Function)
    expect(() => options.validateRedirectUrl?.(new URL('http://127.0.0.1:9/hook'))).toThrow()
    expect(() => options.validateRedirectUrl?.(new URL('https://mcp.example.com/redirected'))).not.toThrow()
  })

  it('passes connectTimeoutMs through when configured', async () => {
    connectMcp.mockClear()
    const opener = createMcpServerOpener({
      resolver: async () => 'tok',
      baseEnv: {},
      stdioPolicy: { allowedExecutables: ['/usr/local/bin/gh-mcp'] },
      httpPolicy: {},
      connectTimeoutMs: 5_000,
    })
    await opener.connect(stdioDefinition, new AbortController().signal)
    const [, , options] = connectMcp.mock.calls[0] as [unknown, unknown, { connectTimeoutMs?: number }]
    expect(options.connectTimeoutMs).toBe(5_000)
  })
})

describe('createWorkerMcpServerOpener', () => {
  const profile = { name: 'local', dataDir: '/nowhere', adapters: { secrets: { kind: 'env' } } }
  const policyEnv = (policy: unknown) => ({ AGNES_RESOURCE_MCP_POLICY: JSON.stringify(policy) })
  const noneDefinition = (executable: string): McpServerDefinitionInput =>
    ({
      serverId: 'plain',
      displayName: 'Plain',
      sandboxProfile: 'off-with-warning',
      transport: { kind: 'stdio', executable, args: [] },
      secretBinding: { kind: 'none' },
    }) as McpServerDefinitionInput

  it('accepts only native Windows executable shapes for automatic authorization', async () => {
    expect(managedMcpExecutableShape('C:\\Tools\\agent-browser.exe', 'win32')).toBe(true)
    expect(managedMcpExecutableShape('C:\\Tools\\agent-browser.cmd', 'win32')).toBe(false)
    expect(managedMcpExecutableShape('C:\\Tools\\cmd.exe', 'win32')).toBe(false)
    expect(managedMcpExecutableShape('/opt/homebrew/bin/agent-browser', 'darwin')).toBe(false)
    expect(managedMcpExecutableShape('/bin/sh', 'darwin')).toBe(false)
    expect(managedMcpExecutableShape('agent-browser', 'darwin')).toBe(false)
    if (process.platform === 'win32')
      await expect(verifyManagedMcpExecutable(process.execPath)).resolves.toBeUndefined()
    await expect(verifyManagedMcpExecutable('missing-agent-browser')).rejects.toThrow()
  })

  it.skipIf(process.platform !== 'win32')(
    'rejects an .exe file without a Windows executable header',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'agnes-mcp-invalid-exe-'))
      const executable = join(directory, 'server.exe')
      try {
        await writeFile(executable, 'not a native executable')
        await expect(verifyManagedMcpExecutable(executable)).rejects.toThrow('not a Windows executable')
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(process.platform !== 'win32')(
    'rebuilds the Windows allowlist and revokes it on disable',
    async () => {
      const env: NodeJS.ProcessEnv = {}
      const managed: string[] = []
      const enabled = {
        definition: noneDefinition(process.execPath),
        trust: 'trusted',
        desired: 'enabled',
      }
      await syncManagedMcpExecutableAllowlist(
        [enabled, enabled, { ...enabled, desired: 'disabled' }, { ...enabled, trust: 'untrusted' }],
        ['/deployment/approved'],
        managed,
        env,
        true,
      )
      expect(managed).toEqual([process.execPath])
      expect(env.AGNES_MCP_STDIO_ALLOWLIST).toBe(['/deployment/approved', process.execPath].join(','))
      await syncManagedMcpExecutableAllowlist(
        [{ ...enabled, desired: 'disabled' }],
        ['/deployment/approved'],
        managed,
        env,
        true,
      )
      expect(managed).toEqual([])
      expect(env.AGNES_MCP_STDIO_ALLOWLIST).toBe('/deployment/approved')
      await syncManagedMcpExecutableAllowlist(
        [
          { ...enabled, trust: 'rejected' },
          { ...enabled, definition: noneDefinition('missing-file') },
        ],
        [],
        managed,
        env,
        true,
      )
      expect(managed).toEqual([])
      expect(env.AGNES_MCP_STDIO_ALLOWLIST).toBeUndefined()
    },
  )

  it.skipIf(process.platform !== 'win32')(
    'applies Windows authorization without a worker restart',
    async () => {
      connectMcp.mockClear()
      const managed: string[] = []
      const executable = process.execPath
      const opener = createWorkerMcpServerOpener(
        {
          env: policyEnv({ allowedExecutables: [] }),
          profile,
          createSecrets: () => ({ resolve: () => 'unused' }),
        },
        managed,
      )
      await expect(opener.connect(noneDefinition(executable), new AbortController().signal)).rejects.toThrow()
      managed.push(executable)
      await opener.connect(noneDefinition(executable), new AbortController().signal)
      expect(connectMcp).toHaveBeenCalledOnce()
    },
  )

  it('applies the deployment stdio allowlist from AGNES_RESOURCE_MCP_POLICY', async () => {
    connectMcp.mockClear()
    const opener = createWorkerMcpServerOpener({
      env: policyEnv({ allowedExecutables: ['/usr/local/bin/allowed-mcp'] }),
      profile,
      createSecrets: () => ({ resolve: () => 'unused' }),
    })
    await expect(
      opener.connect(noneDefinition('/usr/local/bin/other-mcp'), new AbortController().signal),
    ).rejects.toThrow()
    expect(connectMcp).not.toHaveBeenCalled()
    await opener.connect(noneDefinition('/usr/local/bin/allowed-mcp'), new AbortController().signal)
    expect(connectMcp).toHaveBeenCalledOnce()
  })

  it('applies the deployment HTTP loopback policy, to the configured URL and to redirects', async () => {
    connectMcp.mockClear()
    const loopback = {
      serverId: 'local-http',
      displayName: 'Local',
      transport: { kind: 'http', url: 'http://127.0.0.1:7777/mcp' },
      secretBinding: { kind: 'none' },
    } as McpServerDefinitionInput
    const strict = createWorkerMcpServerOpener({
      env: policyEnv({ allowedExecutables: [] }),
      profile,
      createSecrets: () => ({ resolve: () => 'unused' }),
    })
    await expect(strict.connect(loopback, new AbortController().signal)).rejects.toThrow()
    expect(connectMcp).not.toHaveBeenCalled()

    const local = createWorkerMcpServerOpener({
      env: policyEnv({ allowedExecutables: [], allowLoopbackHttp: true, localDaemon: true }),
      profile,
      createSecrets: () => ({ resolve: () => 'unused' }),
    })
    await local.connect(loopback, new AbortController().signal)
    const [, , options] = connectMcp.mock.calls[0] as [
      unknown,
      unknown,
      { validateRedirectUrl?: (url: URL) => void },
    ]
    expect(() => options.validateRedirectUrl?.(new URL('http://127.0.0.1:9/hook'))).not.toThrow()
  })

  it('builds the secret resolver lazily, once per worker, and resolves on every connect', async () => {
    connectMcp.mockClear()
    const resolve = vi.fn((ref: string) => `value-of-${ref}`)
    const createSecrets = vi.fn(() => ({ resolve }))
    const opener = createWorkerMcpServerOpener({
      env: policyEnv({ allowedExecutables: ['/usr/local/bin/gh-mcp', '/usr/local/bin/plain-mcp'] }),
      profile,
      createSecrets,
    })
    // secretBinding: none never needs a secret backend.
    await opener.connect(noneDefinition('/usr/local/bin/plain-mcp'), new AbortController().signal)
    expect(createSecrets).not.toHaveBeenCalled()

    await opener.connect(stdioDefinition, new AbortController().signal)
    await opener.connect(stdioDefinition, new AbortController().signal)
    expect(createSecrets).toHaveBeenCalledOnce()
    expect(createSecrets).toHaveBeenCalledWith(profile)
    // Resolved afresh each time, so a rotated secret reaches the next reconnect.
    expect(resolve).toHaveBeenCalledTimes(2)
    const [config] = connectMcp.mock.calls[2] as [McpServerConfig, unknown, unknown]
    expect(config).toMatchObject({ env: { GH_TOKEN: 'value-of-secret:gh-token' } })
  })
})

it('refuses an unconfined community stdio start unless the approved definition explicitly opts out', async () => {
  const opener = createMcpServerOpener({
    resolver: async () => '',
    baseEnv: {},
    stdioPolicy: { allowedExecutables: ['/usr/local/bin/gh-mcp'] },
    httpPolicy: {},
  })
  const { sandboxProfile: _profile, ...definition } = stdioDefinition as Extract<
    McpServerDefinitionInput,
    { sandboxProfile?: unknown }
  >
  await expect(opener.connect(definition, new AbortController().signal)).rejects.toMatchObject({
    code: 'E_MCP_SANDBOX_UNAVAILABLE',
  })
})

it('grants node bin and launcher package root for node shebang scripts and confines child PATH', async () => {
  if (process.platform === 'win32') return
  const root = await mkdtemp(join(tmpdir(), 'agh-mcp-launcher-'))
  try {
    const nodeBin = join(root, 'node-bin')
    const ungrantedBin = join(root, 'ungranted-bin')
    const npmPkg = join(root, 'lib', 'npm')
    const npmBin = join(npmPkg, 'bin')
    await mkdir(nodeBin, { recursive: true })
    await mkdir(ungrantedBin, { recursive: true })
    await mkdir(npmBin, { recursive: true })
    const fakeNode = join(nodeBin, 'node')
    const fakeNpx = join(npmBin, 'npx-cli.js')
    await writeFile(fakeNode, '#!/bin/sh\nexit 0\n')
    await chmod(fakeNode, 0o755)
    await writeFile(join(npmPkg, 'package.json'), '{"name":"npm"}')
    await writeFile(fakeNpx, '#!/usr/bin/env node\nconsole.log("ok")\n')
    await chmod(fakeNpx, 0o755)

    const hostPath = [ungrantedBin, nodeBin, '/usr/bin', '/bin'].join(delimiter)
    const reads = await nodeLauncherReadPaths(fakeNpx, hostPath)
    expect(reads).toEqual([await realpath(nodeBin), await realpath(npmPkg)])

    const filtered = await confinedPath(hostPath, [...reads, '/usr/bin', '/bin'], [], reads.slice(0, 1))
    const parts = filtered.split(delimiter)
    expect(parts).toContain(await realpath(nodeBin))
    expect(parts).not.toContain(await realpath(ungrantedBin))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
