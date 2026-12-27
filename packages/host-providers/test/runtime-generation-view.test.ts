import { noopHooks, ResourceRegistry, ToolRegistry } from '@agnes/core'
import { Type } from '@sinclair/typebox'
import { describe, expect, it } from 'vitest'
import {
  generationRegistries,
  prepareGenerationOwnerReplacement,
  publishedSessionRuntime,
  retainGenerationRegistries,
} from '../src/runtime-generation-view.js'

describe('published generation runtime view', () => {
  it('does not reuse Kernel shared tables across composite revisions', () => {
    const cache = new Map()
    const kernelTools = new ToolRegistry()
    const first = publishedSessionRuntime({
      compositeRevision: '1'.repeat(64),
      cache,
      hooks: noopHooks,
    })
    const second = publishedSessionRuntime({
      compositeRevision: '2'.repeat(64),
      cache,
      hooks: noopHooks,
    })
    const again = publishedSessionRuntime({
      compositeRevision: '1'.repeat(64),
      cache,
      hooks: noopHooks,
    })
    expect(first.tools).not.toBe(kernelTools)
    expect(first.tools).not.toBe(second.tools)
    expect(first.resources).not.toBe(second.resources)
    expect(again.tools).toBe(first.tools)
    expect(generationRegistries(cache, '1'.repeat(64)).tools).toBe(first.tools)
  })

  it('snapshots a revision afresh once it is no longer the retained one', () => {
    const cache = new Map()
    const a = generationRegistries(cache, 'a'.repeat(64))
    const b = generationRegistries(cache, 'b'.repeat(64))
    retainGenerationRegistries(cache, 'b'.repeat(64))
    expect(generationRegistries(cache, 'b'.repeat(64)).tools).toBe(b.tools)
    expect(generationRegistries(cache, 'a'.repeat(64)).tools).not.toBe(a.tools)
    retainGenerationRegistries(cache, undefined)
    expect(cache.size).toBe(0)
  })

  it('keys overlay candidate runtime by the candidate composite revision, not a live Kernel table', () => {
    const cache = new Map()
    const kernelTools = new ToolRegistry()
    const kernelResources = new ResourceRegistry()
    const candidateRevision = 'c'.repeat(64)
    const runtime = publishedSessionRuntime({
      compositeRevision: candidateRevision,
      cache,
      hooks: noopHooks,
    })
    expect(runtime.tools).not.toBe(kernelTools)
    expect(runtime.resources).not.toBe(kernelResources)
    expect(generationRegistries(cache, candidateRevision).tools).toBe(runtime.tools)
  })

  it('keys session registries by runtime registry revision, not composite artifact revision', () => {
    const cache = new Map()
    const first = publishedSessionRuntime({
      compositeRevision: '1'.repeat(64),
      runtimeRegistryRevision: 'r'.repeat(64),
      cache,
      hooks: noopHooks,
    })
    const webOnly = publishedSessionRuntime({
      compositeRevision: '2'.repeat(64),
      runtimeRegistryRevision: 'r'.repeat(64),
      cache,
      hooks: noopHooks,
    })
    const registryChanged = publishedSessionRuntime({
      compositeRevision: '3'.repeat(64),
      runtimeRegistryRevision: 's'.repeat(64),
      cache,
      hooks: noopHooks,
    })

    expect(webOnly.tools).toBe(first.tools)
    expect(webOnly.resources).toBe(first.resources)
    expect(registryChanged.tools).not.toBe(first.tools)
    expect(registryChanged.resources).not.toBe(first.resources)
  })

  it('snapshots attested registrations into a generation without mutating an older generation', () => {
    const cache = new Map()
    const tools = new ToolRegistry()
    const resources = new ResourceRegistry()
    const source = {
      source: 'agnes/generation-test',
      trust: 'builtin' as const,
      pluginRowId: 'ext:fixture/main',
      sideCall: true as const,
      executionBinding: {
        rowId: 'ext:fixture',
        exportName: 'read',
        snapshotId: 'snapshot',
        configDigest: 'a'.repeat(64),
      },
    }
    tools.add(
      {
        name: 'generation_one',
        description: 'first generation',
        parameters: Type.Object({}),
        meta: {
          isReadOnly: true,
          isDestructive: false,
          isConcurrencySafe: true,
          isOpenWorld: false,
          replay: 'safe',
          costHint: undefined,
          deferLoading: undefined,
          requiresApproval: undefined,
        },
        execute: async () => ({ content: [] }),
      } as never,
      source,
    )
    const unavailable = () => {
      throw new Error('not invoked')
    }
    const registered = tools.resolve('generation_one')
    if (!registered) throw new Error('missing fixture')
    tools.add(
      { ...registered, name: 'native_fixture' },
      {
        ...source,
        packageIdentity: 'fixture',
        packageVersion: '1.0.0',
        executionDomain: 'host-native-action',
        actionReview: {
          generation: 'gen',
          instanceId: 'instance',
          integrity: 'signed',
          prepare: unavailable,
          recheck: unavailable,
          commitCheck: unavailable,
          issuePermit: unavailable,
          invocation: unavailable,
        },
      },
    )
    resources.register({ id: 'generation-one', kind: 'skill', name: 'one', description: 'one' }, source)
    const first = publishedSessionRuntime({
      compositeRevision: '1'.repeat(64),
      cache,
      hooks: noopHooks,
      seed: { tools, resources },
    })
    const native = first.tools.resolve('native_fixture')
    expect(native?.executionDomain).toBe('host-native-action')
    expect(native?.definitionFingerprint).toBe(tools.resolve('native_fixture')?.definitionFingerprint)
    if (!native) throw new Error('missing native tool')
    expect(() => new ToolRegistry().adoptNative({ ...native })).toThrow(/Host registration/)
    expect(native).not.toHaveProperty('actionReview')
    expect(native?.source).not.toHaveProperty('actionReview')
    expect(first.tools.resolve('generation_one')?.executionBinding).toEqual(source.executionBinding)
    expect(first.tools.resolve('generation_one')?.source).toEqual({
      source: 'agnes/generation-test',
      trust: 'builtin',
      pluginRowId: 'ext:fixture/main',
      sideCall: true,
    })
    tools.add(
      {
        name: 'generation_two',
        source: { source: 'forged/owner', trust: 'builtin', pluginRowId: 'ext:forged/main', sideCall: true },
        description: 'second generation',
        parameters: Type.Object({}),
        meta: {
          isReadOnly: true,
          isDestructive: false,
          isConcurrencySafe: true,
          isOpenWorld: false,
          replay: 'safe',
          costHint: undefined,
          deferLoading: undefined,
          requiresApproval: undefined,
        },
        execute: async () => ({ content: [] }),
      } as never,
      { source: 'agnes/ordinary', trust: 'trusted' },
    )
    resources.register({ id: 'generation-two', kind: 'skill', name: 'two', description: 'two' }, source)
    const second = publishedSessionRuntime({
      compositeRevision: '2'.repeat(64),
      cache,
      hooks: noopHooks,
      seed: { tools, resources },
    })
    expect(second.tools.resolve('generation_two')?.source).toEqual({
      source: 'agnes/ordinary',
      trust: 'trusted',
    })
    expect(first.tools.list().map((tool) => tool.name)).toEqual(['generation_one', 'native_fixture'])
    expect(first.resources.snapshot().map(({ entry }) => entry.id)).toEqual(['generation-one'])
    expect(
      second.tools
        .list()
        .map((tool) => tool.name)
        .sort(),
    ).toEqual(['generation_one', 'generation_two', 'native_fixture'])
    expect(
      second.resources
        .snapshot()
        .map(({ entry }) => entry.id)
        .sort(),
    ).toEqual(['generation-one', 'generation-two'])
  })

  it('replaces one owner in a bound generation without copying unrelated Kernel registrations', () => {
    const source = {
      source: 'agnes/reloadable',
      trust: 'builtin' as const,
      pluginRowId: 'ext:fixture/main',
      sideCall: true as const,
    }
    const other = { source: 'agnes/unrelated', trust: 'builtin' as const }
    const tool = (name: string) =>
      ({
        name,
        description: name,
        parameters: Type.Object({}),
        meta: {
          isReadOnly: true,
          isDestructive: false,
          isConcurrencySafe: true,
          isOpenWorld: false,
          replay: 'safe',
          costHint: undefined,
          deferLoading: undefined,
          requiresApproval: undefined,
        },
        execute: async () => ({ content: [] }),
      }) as never
    const initialTools = new ToolRegistry()
    const initialResources = new ResourceRegistry()
    initialTools.add(tool('reload_old'), source)
    initialTools.add(tool('unrelated_tool'), other)
    initialResources.register({ id: 'reload-old', kind: 'skill', name: 'old', description: 'old' }, source)
    initialResources.register(
      { id: 'unrelated-resource', kind: 'skill', name: 'other', description: 'other' },
      other,
    )
    const generation = generationRegistries(new Map(), 'r'.repeat(64), {
      tools: initialTools,
      resources: initialResources,
    })
    expect(generation.tools.resolve('reload_old')?.source).toMatchObject({
      pluginRowId: 'ext:fixture/main',
      sideCall: true,
    })
    const refreshedTools = new ToolRegistry()
    const refreshedResources = new ResourceRegistry()
    refreshedTools.add(tool('reload_new'), { source: source.source, trust: source.trust })
    refreshedTools.add(tool('unrelated_tool'), other)
    refreshedResources.register({ id: 'reload-new', kind: 'skill', name: 'new', description: 'new' }, source)
    refreshedResources.register(
      { id: 'unrelated-resource', kind: 'skill', name: 'other', description: 'other' },
      other,
    )

    const replacement = prepareGenerationOwnerReplacement(generation, source.source, {
      tools: refreshedTools,
      resources: refreshedResources,
    })
    replacement.commit()
    replacement.finalize()
    expect(generation.tools.resolve('reload_new')?.source).toEqual({
      source: 'agnes/reloadable',
      trust: 'builtin',
    })

    expect(
      generation.tools
        .list()
        .map((item) => item.name)
        .sort(),
    ).toEqual(['reload_new', 'unrelated_tool'])
    expect(
      generation.resources
        .snapshot()
        .map(({ entry }) => entry.id)
        .sort(),
    ).toEqual(['reload-new', 'unrelated-resource'])

    const grantedTools = new ToolRegistry()
    grantedTools.add(tool('reload_granted'), source)
    const granted = prepareGenerationOwnerReplacement(generation, source.source, {
      tools: grantedTools,
      resources: new ResourceRegistry(),
    })
    granted.commit()
    granted.finalize()
    expect(generation.tools.resolve('reload_granted')?.source).toMatchObject({
      pluginRowId: 'ext:fixture/main',
      sideCall: true,
    })
    const revokedTools = new ToolRegistry()
    revokedTools.add(tool('reload_granted'), { source: source.source, trust: source.trust })
    const revoked = prepareGenerationOwnerReplacement(generation, source.source, {
      tools: revokedTools,
      resources: new ResourceRegistry(),
    })
    revoked.commit()
    revoked.finalize()
    expect(generation.tools.resolve('reload_granted')?.source).toEqual({
      source: 'agnes/reloadable',
      trust: 'builtin',
    })
  })
})
