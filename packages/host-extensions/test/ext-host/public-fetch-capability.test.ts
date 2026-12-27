import type { BoundHistoryView, ExtensionManifest, ToolContext } from '@agnes/extension-api'
import { assertCapabilityCeiling, manifestCapabilities } from '@agnes/package-manager'
import { bundledHistoryTool } from '@agnes/protocol/bundled-history-tool'
import { describe, expect, it, vi } from 'vitest'
import { capabilityToolContext } from '../../src/ext-host/tool-context-capabilities.js'

const manifest = (enabled = false): ExtensionManifest => ({
  id: 'test/web',
  version: '1.0.0',
  apiRange: '^5.0.0',
  entry: './index.js',
  capabilities: { network: ['example.com'], ...(enabled ? { 'network.publicRead': true } : {}) },
})
const raw = () =>
  ({ net: { fetch: vi.fn(), fetchPublic: vi.fn(async () => ({ url: 'ok' })) } }) as unknown as ToolContext

describe('independent public retrieval grant', () => {
  it('does not infer public access from a normal network grant', () => {
    const ctx = raw()
    const projected = capabilityToolContext(manifest(), ctx)
    expect(() => projected.net.fetchPublic?.('https://example.com')).toThrow('E_CAPABILITY_UNDECLARED')
    expect(ctx.net.fetchPublic).not.toHaveBeenCalled()
    expect(manifestCapabilities(manifest(true))).toContain('network.publicRead')
    expect(() => assertCapabilityCeiling(manifest(true), ['network'])).toThrow(
      'extension exceeds capability ceiling',
    )
  })
  it('passes public retrieval without widening ordinary fetch', async () => {
    const ctx = raw(),
      projected = capabilityToolContext(manifest(true), ctx)
    await projected.net.fetchPublic?.('https://other.example')
    expect(ctx.net.fetchPublic).toHaveBeenCalledWith('https://other.example')
    expect(() => projected.net.fetch('https://other.example')).toThrow('E_CAPABILITY_UNDECLARED')
  })
  it('fails closed when an older host lacks the method', () => {
    const projected = capabilityToolContext(manifest(true), {
      net: { fetch: vi.fn() },
    } as unknown as ToolContext)
    expect(() => projected.net.fetchPublic?.('https://example.com')).toThrow('unavailable')
    expect(projected.subagent.list).toBeUndefined()
  })
  it('preserves child controls only behind the declared subagent capability', async () => {
    const child = { id: 'child', providerId: 'in-process', status: 'idle', continuable: true }
    const ctx = {
      ...raw(),
      subagent: {
        list: async () => [child],
        models: async () => [],
        sendMessage: async (key: string, text: string) => ({ messageId: `${key}:${text}` }),
        interrupt: async () => ({ accepted: true }),
      },
    } as unknown as ToolContext
    const denied = capabilityToolContext(manifest(), ctx)
    for (const method of ['list', 'models', 'sendMessage', 'interrupt'] as const)
      expect(denied.subagent[method]).toBeUndefined()
    for (const operation of [
      () => denied.subagent.fork('task'),
      () => denied.subagent.spawn('task'),
      () => denied.subagent.collect('child'),
      () => denied.subagent.cancel('child'),
      () => denied.subagent.resume('child'),
    ])
      expect(operation).toThrow('E_CAPABILITY_UNDECLARED')
    const allowed = capabilityToolContext({ ...manifest(), capabilities: { subagent: true } }, ctx)
    expect(await allowed.subagent.list?.()).toEqual([child])
    expect(await allowed.subagent.models?.()).toEqual([])
    expect(await allowed.subagent.sendMessage?.('child', 'next')).toEqual({ messageId: 'child:next' })
    expect(await allowed.subagent.interrupt?.('child')).toEqual({ accepted: true })
  })
})

it('preserves named and two-argument MCP catalog subscriptions when projecting tools', () => {
  const name = 'mcp__lookup__ping'
  const withdrawn = vi.fn()
  const dispose = vi.fn()
  const watch = vi.fn((_serverId: string, notify: () => void, watchedName?: string) => {
    if (watchedName === name) notify()
    return dispose
  })
  const { tools } = capabilityToolContext(manifest(), {
    ...raw(),
    tools: { invoke: vi.fn(), list: () => [], watchMcpCatalog: watch },
  })
  const subscribe = tools.watchMcpCatalog
  if (!subscribe) throw new Error('missing projected catalog watch')
  const stopNamed = subscribe('lookup', withdrawn, name)
  expect(withdrawn).toHaveBeenCalledOnce()
  const stopServer = subscribe('lookup', withdrawn)
  expect(watch).toHaveBeenLastCalledWith('lookup', withdrawn)
  expect(withdrawn).toHaveBeenCalledOnce()
  stopNamed()
  stopServer()
  expect(dispose).toHaveBeenCalledTimes(2)
})

it('keeps peer history tied to the original invocation and its Host grant', async () => {
  const scope = new AbortController()
  let current = true
  const peer = {
    session: 'other',
    incarnation: 'i2',
    lane: 'main',
    cut: 4,
    workspace: '/test',
    principal: 'p',
    authEpoch: 'epoch',
    digest: 'digest',
    purpose: 'search' as const,
    current: () => true,
    authorize: () => true,
    authorizeEvent: () => true,
    verifyDelivery: async () => true,
    projectAuthorized: async (
      project: (event: {
        type: string
        ts: string | number
        origin: string
        trust: string
        data: unknown
      }) => string,
    ) => {
      const hashes = new Map<number, string>()
      for (const seq of [1, 2])
        hashes.set(
          seq,
          project({ type: 'user/message', ts: 't', origin: 'principal', trust: 'trusted', data: seq }),
        )
      return hashes
    },
    physicalEvent: () => 'host only',
  }
  const source = {
    ...peer,
    session: 'here',
    incarnation: 'i1',
    current: () => current,
    independent: async (key: string, incarnation: string, cut: number) =>
      key === peer.session && incarnation === peer.incarnation && cut === peer.cut ? peer : undefined,
  }
  const context = {
    ...raw(),
    signal: scope.signal,
    authorizeHistory: async (): Promise<BoundHistoryView> => source,
  }
  const trusted = capabilityToolContext(
    manifest(),
    context,
    bundledHistoryTool('agnes/session-query', 'builtin', '@agnes/base', 'session_search'),
  )
  const view = await trusted.authorizeHistory!()
  expect(view.independent).toBeTypeOf('function')
  expect(await view.independent!('other', 'wrong', 4)).toBeUndefined()
  const found = await view.independent!('other', 'i2', 4)
  expect(found?.session).toBe('other')
  expect(found).not.toHaveProperty('physicalEvent')
  expect(found).not.toHaveProperty('independent')
  const origin = { session: 'other', incarnation: 'i2', lane: 'main' }
  expect(found?.authorize(origin, 1)).toBe(true)
  expect(found?.authorizeEvent(origin, 1, 'e1', 'd1', 'user/message')).toBe(true)
  expect(await found?.verifyDelivery()).toBe(true)
  const seen: unknown[] = []
  await expect(
    found?.projectAuthorized((event) => {
      seen.push(event.data)
      current = false
      return 'hash'
    }),
  ).rejects.toThrow()
  expect(seen).toEqual([1])
  expect(found?.current()).toBe(false)
  expect(view.authorize(origin, 1)).toBe(false)
  expect(view.authorizeEvent(origin, 1, 'e1', 'd1', 'user/message')).toBe(false)
  expect(found?.authorize(origin, 1)).toBe(false)
  expect(found?.authorizeEvent(origin, 1, 'e1', 'd1', 'user/message')).toBe(false)
  expect(await found?.verifyDelivery()).toBe(false)
  await expect(found?.projectAuthorized(() => 'hash')).rejects.toThrow()
  current = true
  scope.abort()
  expect(found?.current()).toBe(false)
  expect(found?.authorize(origin, 1)).toBe(false)
  expect(found?.authorizeEvent(origin, 1, 'e1', 'd1', 'user/message')).toBe(false)
  expect(await found?.verifyDelivery()).toBe(false)
  await expect(view.independent!('other', 'i2', 4)).rejects.toThrow()
  await expect(found?.projectAuthorized(() => 'hash')).rejects.toThrow()
})

it('withholds history authority from ordinary tools and closes a trusted reader on invocation abort', async () => {
  const scope = new AbortController()
  const lifecycle = new AbortController()
  const context = {
    ...raw(),
    signal: AbortSignal.any([scope.signal, lifecycle.signal]),
    refReader: {
      first: vi.fn(async (_ref: string, _mode: string, _bytes?: number, signal?: AbortSignal) => {
        lifecycle.abort()
        expect(signal?.aborted).toBe(true)
        expect(scope.signal.aborted).toBe(false)
        return { ok: false as const, code: 'UNAVAILABLE' as const }
      }),
      next: vi.fn(),
    },
    authorizeHistory: vi.fn(async (signal?: AbortSignal) => {
      await new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true }))
      signal?.throwIfAborted()
      throw Error('missing cancellation')
    }),
  }
  for (const [source, trust, owner, name] of [
    ['external/plugin', 'builtin', '@agnes/base', 'session_ref_read'],
    ['agnes/session-query', 'user', '@agnes/base', 'session_ref_read'],
    ['agnes/session-query', 'builtin', 'external/package', 'session_ref_read'],
    ['agnes/session-query', 'builtin', '@agnes/base', 'unrelated_tool'],
  ] as const) {
    const projection = capabilityToolContext(
      manifest(),
      context,
      bundledHistoryTool(source, trust, owner, name),
    )
    expect(projection).not.toHaveProperty('refReader')
    expect(projection).not.toHaveProperty('authorizeHistory')
  }
  const trusted = capabilityToolContext(
    manifest(),
    context,
    bundledHistoryTool('agnes/session-query', 'builtin', '@agnes/base', 'session_ref_read'),
  )
  const authority = expect(trusted.authorizeHistory!()).rejects.toThrow()
  await expect(trusted.refReader!.first('r1.1.1', 'snapshot')).rejects.toThrow()
  await authority
  await expect(trusted.refReader!.next('cursor')).rejects.toThrow()
  expect(context.refReader.next).not.toHaveBeenCalled()
})
