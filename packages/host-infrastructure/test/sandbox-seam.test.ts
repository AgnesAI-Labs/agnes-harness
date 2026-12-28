import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SeamWorkspace } from '@agnes/core'
import { testFsPolicy } from '@agnes/core/testkit'
import { SHELL_SENTINEL, SHELL_STDIN_SENTINEL } from '@agnes/extension-api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSandboxSeam } from '../src/sandbox-seam.js'

function workspace(overrides: Partial<SeamWorkspace> = {}) {
  const policy = testFsPolicy('/work/proj')
  let bound: string | null = policy.digest
  const confine = vi.fn(({ argv }: { argv: readonly string[]; cwd: string }) => ['sandbox', ...argv])
  const ready = vi.fn(async () => ({ confine }))
  const exec = vi.fn(async () => ({ code: 0, stdout: 'ok', stderr: '', truncated: false }))
  const value: SeamWorkspace = {
    root: '/work/proj',
    policy,
    readiness: { ready },
    shell: 'posix',
    execBackend: 'l1',
    enforcement: { level: 'full', scope: ['file', 'network', 'process'] },
    exec,
    binding: () => ({ policyDigest: bound }),
    ...overrides,
  }
  return { value, ready, confine, exec, setBound: (digest: string | null) => (bound = digest) }
}

const executionPolicy = (value: SeamWorkspace) => ({
  workspaceRoot: value.root,
  digest: value.policy.digest,
  fsRead: { allow: ['/'], deny: ['/work/proj/.git', '/work/proj/.agh/secrets'] },
  fsWrite: {
    allow: ['/work/proj'],
    deny: ['/work/proj/.git', '/work/proj/.agh/secrets'],
  },
  network: { mode: 'deny', hosts: [] },
  requiredEnforcement: value.enforcement,
})

/** A PATH of one directory that holds only the named executables. */
let bin: string | undefined
function pathWith(...names: string[]) {
  bin = mkdtempSync(join(tmpdir(), 'agnes-seam-path-'))
  for (const name of names) writeFileSync(join(bin, name), '', { mode: 0o755 })
  vi.stubEnv('PATH', bin)
}
afterEach(() => {
  vi.unstubAllEnvs()
  if (bin) rmSync(bin, { recursive: true, force: true })
  bin = undefined
})

describe('Host-bound sandbox seam', () => {
  it('passes an explicit network wildcard as unrestricted network, keeping the file fence', async () => {
    const w = workspace()
    const policy = { ...w.value.policy, networkAllow: ['*'] }
    const seam = await createSandboxSeam().forWorkspace({ ...w.value, policy })
    await seam.exec(['printf', 'ok'], { cwd: w.value.root })
    expect(w.exec).toHaveBeenCalledWith(
      expect.arrayContaining(['printf', 'ok']),
      expect.objectContaining({
        sandbox: expect.objectContaining({
          policy: expect.objectContaining({
            network: { mode: 'allow', hosts: [] },
            fsWrite: expect.objectContaining({ allow: ['/work/proj'] }),
          }),
        }),
      }),
    )
  })

  it('keeps the package seam inert until Host supplies a workspace', async () => {
    const factory = createSandboxSeam()
    await expect(factory.confine(['echo'])).rejects.toMatchObject({ code: 'E_WORKSPACE_REQUIRED' })
    expect(() => factory.fsPolicy()).toThrow('E_WORKSPACE_REQUIRED')
  })

  it('consumes only no-argument readiness and returns the exact Host policy', async () => {
    const factory = createSandboxSeam()
    const ws = workspace()
    const seam = await factory.forWorkspace(ws.value)
    expect(ws.ready).toHaveBeenCalledOnce()
    expect(ws.ready).toHaveBeenCalledWith(undefined)
    expect(seam.fsPolicy()).toBe(ws.value.policy)
    await expect(seam.confine(['/bin/true'])).resolves.toEqual(['sandbox', '/bin/true'])
    expect(ws.confine).toHaveBeenLastCalledWith({ argv: ['/bin/true'], cwd: '/work/proj' })
  })

  it('routes exec through the opaque backend and Host-bound exec without compiling policy', async () => {
    const factory = createSandboxSeam()
    const ws = workspace()
    const seam = await factory.forWorkspace(ws.value)
    await seam.exec(['$SHELL', 'printf hi'], { cwd: '/work/proj/subdir', stdin: 'input' })
    expect(ws.confine).toHaveBeenCalledWith({
      argv: ['sh', '-c', 'printf hi'],
      cwd: '/work/proj/subdir',
    })
    expect(ws.exec).toHaveBeenCalledWith(['sandbox', 'sh', '-c', 'printf hi'], {
      cwd: '/work/proj/subdir',
      stdin: 'input',
      sandbox: {
        policyDigest: ws.value.policy.digest,
        backend: 'l1',
        policy: executionPolicy(ws.value),
        enforcement: ws.value.enforcement,
      },
    })
  })

  it('carries inbound-only loopback authority and refuses unconfined or external bindings', async () => {
    const handle = {
      enforcement: { level: 'full' as const, scope: ['file', 'network', 'process'] as const },
      exited: Promise.resolve({ code: 0 }),
      onOutput: () => () => {},
      write: async () => {},
      resize: async () => {},
      signal: async () => {},
      close: async () => {},
    }
    const ws = workspace({
      policy: { ...testFsPolicy('/work/proj'), loopbackServe: true },
      openProcess: vi.fn(async (_argv, opts) =>
        opts.stdin ? { ...handle, stdinSealed: true as const } : handle,
      ),
    })
    pathWith('bash')
    const seam = await createSandboxSeam().forWorkspace(ws.value)
    await seam.exec(['/bin/true'], { cwd: ws.value.root })
    expect(ws.exec).toHaveBeenCalledWith(
      ['sandbox', '/bin/true'],
      expect.objectContaining({
        sandbox: expect.objectContaining({
          policy: expect.objectContaining({ network: { mode: 'loopback-serve', hosts: [] } }),
        }),
      }),
    )
    await expect(seam.openProcess!({ argv: ['$SHELL', 'node server.js'] })).resolves.toBe(handle)
    await expect(seam.openProcess!({ argv: ['sh', '-c', 'node server.js'] })).resolves.toBe(handle)
    await expect(seam.openProcess!({ argv: ['bash', '-c', 'node server.js'] })).resolves.toBe(handle)
    const program = 'printf done'
    await expect(seam.openProcess!({ argv: ['sh', '-s'], oneShotScript: program })).resolves.toMatchObject({
      stdinSealed: true,
    })
    expect(ws.value.openProcess).toHaveBeenLastCalledWith(
      ['sandbox', 'sh', '-s'],
      expect.objectContaining({
        stdin: program,
        sandbox: expect.objectContaining({
          policy: expect.objectContaining({ network: { mode: 'loopback-serve', hosts: [] } }),
        }),
      }),
    )
    for (const request of [
      { argv: ['sh', '-i'], oneShotScript: program },
      { argv: ['sh', '-s'], oneShotScript: program, pty: { columns: 80, rows: 24 } },
    ])
      await expect(seam.openProcess!(request)).rejects.toThrow('invalid one-shot shell request')
    for (const request of [
      { argv: ['bash', '--noprofile', '--norc', '-s'] },
      { argv: ['zsh', '-f', '-s'] },
      { argv: [SHELL_STDIN_SENTINEL] },
      { argv: ['node', 'server.js'] },
      { argv: ['sh', '-s'] },
      { argv: ['/bin/sh', '-s'] },
      { argv: ['sh', '-i'] },
      { argv: ['/bin/bash', '--noprofile', '--norc', '-s'] },
      { argv: ['bash', '-lc', 'node server.js'] },
      { argv: ['sh', '-lc', 'node server.js'] },
      { argv: ['sh', '-c', 'node server.js', 'extra'] },
      { argv: ['bash', '-c', 'node server.js', 'extra'] },
      { argv: ['sh', '--', '-s'] },
      { argv: ['env', 'sh', '-s'] },
      { argv: ['/usr/bin/env', '-S', 'sh -s'] },
      { argv: ['$SHELL', 'node server.js', '-s'] },
      { argv: [SHELL_STDIN_SENTINEL, '-s'] },
      { argv: ['pwsh', '-NoProfile', '-Command', '-'] },
      { argv: ['powershell', '-NoProfile', '-Command', '-'] },
      { argv: ['sh', '-c', 'node server.js'], pty: { columns: 80, rows: 24 } },
      { argv: ['$SHELL', 'node server.js'], pty: { columns: 80, rows: 24 } },
    ])
      await expect(seam.openProcess!(request)).rejects.toThrow('loopback serving requires one shell command')
    for (const overrides of [
      { execBackend: 'none' as const },
      { execBackend: 'remote' as const },
      { providerId: 'docker' },
    ]) {
      await expect(createSandboxSeam().forWorkspace({ ...ws.value, ...overrides })).rejects.toThrow(
        'loopback serving requires a local L1 backend',
      )
    }
  })

  // The wrapper starts whether or not bash exists and reports a missing one as its own exit, so the
  // caller would never learn that it can use sh instead.
  it('refuses a sandboxed bash that is not installed the way a direct launch does', async () => {
    const openProcess = vi.fn(async () => ({}) as never)
    const local = workspace({ openProcess })
    const seam = await createSandboxSeam().forWorkspace(local.value)
    const bash = { argv: ['bash', '--noprofile', '--norc', '-s'] }
    pathWith()
    await expect(seam.openProcess!(bash)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(openProcess).not.toHaveBeenCalled()
    await seam.openProcess!({ argv: ['sh', '-s'] })
    expect(openProcess).toHaveBeenCalledTimes(1)
    // A provider runs the command on its own machine, where this PATH says nothing.
    const provider = workspace({ openProcess, providerId: 'docker' })
    await (await createSandboxSeam().forWorkspace(provider.value)).openProcess!(bash)
    expect(openProcess).toHaveBeenCalledTimes(2)
  })

  it('reports enforcement only while Host confirms the same bound digest', async () => {
    const factory = createSandboxSeam()
    const ws = workspace()
    const seam = await factory.forWorkspace(ws.value)
    expect(seam.enforcement()).toEqual({ level: 'full', scope: ['file', 'network', 'process'] })
    ws.setBound(null)
    expect(seam.enforcement()).toEqual({ level: 'none', scope: [] })
  })

  it('skips host confinement when a startup provider is selected', async () => {
    const factory = createSandboxSeam()
    const ws = workspace({ providerId: 'docker' })
    const seam = await factory.forWorkspace(ws.value)
    await seam.exec(['/bin/echo', 'hi'], { cwd: '/work/proj' })
    expect(ws.confine).not.toHaveBeenCalled()
    expect(ws.exec).toHaveBeenCalledWith(['/bin/echo', 'hi'], {
      cwd: '/work/proj',
      sandbox: {
        policyDigest: ws.value.policy.digest,
        backend: 'l1',
        provider: 'docker',
        policy: executionPolicy(ws.value),
      },
    })
    await expect(seam.confine(['/bin/echo'])).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    expect(seam.enforcement()).toEqual({ level: 'full', scope: ['file', 'network', 'process'] })
  })

  it('rejects a Host workspace whose root and policy disagree before readiness', async () => {
    const factory = createSandboxSeam()
    const ws = workspace({ root: '/other' })
    await expect(factory.forWorkspace(ws.value)).rejects.toMatchObject({ code: 'E_SANDBOX_WORKSPACE' })
    expect(ws.ready).not.toHaveBeenCalled()
  })
})

describe('Host-bound sandbox seam over a remote workspace', () => {
  it('stamps the remote binding on exec and refuses to confine a local argv', async () => {
    const ws = workspace({ execBackend: 'remote', enforcement: { level: 'none', scope: [] } })
    const seam = await createSandboxSeam().forWorkspace(ws.value)
    await seam.exec(['sh', '-c', 'true'], { cwd: '/work/proj' })
    expect(ws.exec).toHaveBeenCalledWith(['sh', '-c', 'true'], {
      cwd: '/work/proj',
      sandbox: { policyDigest: ws.value.policy.digest, backend: 'remote' },
    })
    expect(ws.confine).not.toHaveBeenCalled()
    await expect(seam.confine(['/bin/true'])).rejects.toThrow(/remote sandbox/)
    expect(seam.fsPolicy()).toBe(ws.value.policy)
    expect(seam.enforcement()).toEqual({ level: 'none', scope: [] })
  })

  it('refuses a remote workspace whose policy the Host has not bound', async () => {
    const ws = workspace({ execBackend: 'remote' })
    ws.setBound(null)
    await expect(createSandboxSeam().forWorkspace(ws.value)).rejects.toMatchObject({
      code: 'E_SANDBOX_WORKSPACE',
    })
  })
})

describe('Host-started Windows write restriction', () => {
  const boundary = {
    contract: 'windows-write-restricted-v1',
    fileWrite: 'acl-partial',
    fileRead: 'unrestricted',
    network: 'unrestricted',
    processTree: 'job-object',
  } as const
  const windows = (overrides: Record<string, unknown> = {}) => {
    const ws = workspace({ shell: 'powershell', execBackend: 'windows-acl' })
    const hostSpawn = {
      enforcementLocation: 'host-spawn' as const,
      boundary,
      owner: 'local',
      policyDigest: ws.value.policy.digest,
    }
    Object.assign(ws.value, {
      enforcement: { level: 'partial', scope: ['file'], boundary },
      hostSpawn,
      openProcess: vi.fn(async () => ({ enforcement: ws.value.enforcement })),
      ...overrides,
    })
    return { ...ws, hostSpawn }
  }

  it('hands the raw argv to the Host with the exact offer, and never confines it', async () => {
    const ws = windows()
    const seam = await createSandboxSeam().forWorkspace(ws.value)
    await seam.exec(['node', '-v'], { cwd: '/work/proj' })
    const pty = { columns: 100, rows: 30 }
    await seam.openProcess!({ argv: ['pwsh'], pty })
    await seam.openProcess!({ argv: [SHELL_STDIN_SENTINEL] })
    expect(ws.confine).not.toHaveBeenCalled()
    const sandbox = {
      policyDigest: ws.value.policy.digest,
      backend: 'windows-acl',
      hostSpawn: ws.hostSpawn,
      enforcement: { level: 'partial', scope: ['file'], boundary },
    }
    expect(ws.exec).toHaveBeenCalledWith(['node', '-v'], {
      cwd: '/work/proj',
      sandbox: expect.objectContaining(sandbox),
    })
    expect(ws.value.openProcess).toHaveBeenCalledWith(['pwsh'], {
      cwd: '/work/proj',
      pty,
      sandbox: expect.objectContaining(sandbox),
    })
    expect(ws.value.openProcess).toHaveBeenCalledWith([SHELL_STDIN_SENTINEL], {
      cwd: '/work/proj',
      sandbox: expect.objectContaining(sandbox),
    })
    await expect(seam.confine(['node'])).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    expect(seam.enforcement()).toEqual({ level: 'partial', scope: ['file'], boundary })
  })

  it('refuses a Windows binding that is not exact', async () => {
    const ws = windows()
    const cases: Record<string, unknown>[] = [
      { hostSpawn: undefined },
      { hostSpawn: { ...ws.hostSpawn, policyDigest: 'e'.repeat(64) } },
      { hostSpawn: { ...ws.hostSpawn, boundary: { ...boundary, network: 'acl-partial' } as never } },
      { enforcement: { level: 'full', scope: ['file', 'network', 'process'] } },
      { providerId: 'remote-box' },
      { execBackend: 'none' },
    ]
    for (const overrides of cases)
      await expect(createSandboxSeam().forWorkspace(windows(overrides).value)).rejects.toMatchObject({
        code: 'E_SANDBOX_WORKSPACE',
      })
  })

  it.each([
    ['another provider', { providerId: 'docker' }],
    ['an unconfined local workspace', { execBackend: 'none' }],
    ['a full local backend', { execBackend: 'l1' }],
    ['a remote workspace', { execBackend: 'remote' }],
  ] as const)('refuses the Windows boundary on %s, where nothing applies it', async (_name, overrides) => {
    const ws = workspace({
      ...overrides,
      enforcement: { level: 'partial', scope: ['file'], boundary },
    })
    await expect(createSandboxSeam().forWorkspace(ws.value)).rejects.toMatchObject({
      code: 'E_SANDBOX_WORKSPACE',
    })
    expect(ws.ready).not.toHaveBeenCalled()
  })
})

it('ends configured one-shot shell input without closing a persistent stdin shell', async () => {
  const handle = {
    enforcement: { level: 'none' as const, scope: [] },
    exited: Promise.resolve({ code: 0 }),
    onOutput: () => () => {},
    write: async () => {},
    resize: async () => {},
    signal: async () => {},
    close: async () => {},
  }
  const openProcess = vi.fn(async (_argv: readonly string[], _opts: unknown) => handle)
  const ws = workspace({
    shell: 'powershell',
    shellCommand: (command) => ['powershell', '-Command', command],
    openProcess,
  })
  const seam = await createSandboxSeam().forWorkspace(ws.value)
  await seam.openProcess!({ argv: [SHELL_SENTINEL, 'exit 7'] })
  expect(openProcess).toHaveBeenLastCalledWith(expect.any(Array), expect.objectContaining({ stdin: '' }))
  await seam.openProcess!({ argv: [SHELL_STDIN_SENTINEL] })
  expect(openProcess.mock.calls.at(-1)?.[1]).not.toHaveProperty('stdin')
  await seam.openProcess!({ argv: [SHELL_SENTINEL, 'interactive'], pty: { columns: 80, rows: 24 } })
  expect(openProcess.mock.calls.at(-1)?.[1]).not.toHaveProperty('stdin')
})
