import type { ToolDef } from '@agnes/extension-api'
import { describe, expect, it, vi } from 'vitest'
import {
  hasAuthenticToolPolicyHash,
  hasCompleteToolPolicyEnvelope,
  resolveValidatedToolCallPolicy,
} from '../src/registry/tool-policy.js'
import { ToolRegistry } from '../src/registry/tools.js'

const meta = {
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: false,
  replay: 'never' as const,
  costHint: undefined,
  deferLoading: undefined,
  requiresApproval: 'destructive' as const,
}

function dynamic(classify: NonNullable<ToolDef['classify']>): ToolDef {
  return {
    name: 'classified_workspace',
    description: 'd',
    parameters: { type: 'object', properties: { action: { type: 'string' } } } as never,
    meta,
    policyVersion: 'classified-v1',
    classify,
    execute: async () => ({ content: [] }),
  }
}

const provenance = {
  source: 'test/classified',
  trust: 'builtin' as const,
  packageIdentity: '@agnes/base',
  packageVersion: '1.0.0',
  executionDomain: 'workspace' as const,
}

describe('resolved tool-call policy envelope', () => {
  it('classifies once and binds a canonical hash, definition fingerprint, and execution domain', () => {
    const classify = vi.fn((args: { action?: string }) => ({
      isReadOnly: args.action === 'inspect',
      isDestructive: args.action !== 'inspect',
      replay: args.action === 'inspect' ? ('safe' as const) : ('never' as const),
      requiresApproval: args.action === 'inspect' ? ('never' as const) : ('destructive' as const),
      approvalScopes: args.action === 'inspect' ? [] : ['workspace:update'],
    }))
    const registry = new ToolRegistry()
    registry.add(dynamic(classify as NonNullable<ToolDef['classify']>), provenance)
    const tool = registry.resolve('classified_workspace')
    if (!tool) throw new Error('missing tool')

    const envelope = resolveValidatedToolCallPolicy(tool, { action: 'update' })
    expect(classify).toHaveBeenCalledTimes(1)
    expect(envelope).toEqual({
      resolvedPolicy: {
        isReadOnly: false,
        isDestructive: true,
        isPresentational: false,
        isConcurrencySafe: false,
        isOpenWorld: false,
        replay: 'never',
        requiresApproval: 'destructive',
        approvalScopes: ['workspace:update'],
        policyVersion: 'classified-v1',
      },
      policyHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      definitionFingerprint: tool.definitionFingerprint,
      executionDomain: 'workspace',
    })
    expect(Object.isFrozen(envelope)).toBe(true)
    expect(Object.isFrozen(envelope.resolvedPolicy)).toBe(true)
    expect(Object.isFrozen(envelope.resolvedPolicy.approvalScopes)).toBe(true)
    expect(hasAuthenticToolPolicyHash(envelope)).toBe(true)
    expect(
      hasAuthenticToolPolicyHash({
        ...envelope,
        resolvedPolicy: { ...envelope.resolvedPolicy, replay: 'safe' },
      }),
    ).toBe(false)
  })

  it('gives legacy static tools an equivalent versioned policy without invoking author code', () => {
    const registry = new ToolRegistry()
    registry.add(
      {
        name: 'write',
        description: 'd',
        parameters: { type: 'object', properties: {} } as never,
        meta,
        execute: async () => ({ content: [] }),
      },
      { source: 'agnes/tools-core', trust: 'builtin' },
    )
    const tool = registry.resolve('write')
    if (!tool) throw new Error('missing tool')
    const envelope = resolveValidatedToolCallPolicy(tool, {})
    expect(envelope.resolvedPolicy).toEqual({
      isReadOnly: false,
      isDestructive: true,
      isPresentational: false,
      isConcurrencySafe: false,
      isOpenWorld: false,
      replay: 'never',
      requiresApproval: 'destructive',
      approvalScopes: [],
      policyVersion: 'static-v1',
    })
  })

  it.each(['isConcurrencySafe', 'isOpenWorld'] as const)(
    'treats a pre-migration policy missing %s as readable but incomplete',
    (field) => {
      const registry = new ToolRegistry()
      registry.add(
        {
          name: 'write',
          description: 'd',
          parameters: { type: 'object', properties: {} } as never,
          meta,
          execute: async () => ({ content: [] }),
        },
        { source: 'agnes/tools-core', trust: 'builtin' },
      )
      const tool = registry.resolve('write')
      if (!tool) throw new Error('missing tool')
      const current = resolveValidatedToolCallPolicy(tool, {})
      const legacyPolicy = { ...current.resolvedPolicy }
      delete legacyPolicy[field]
      expect(
        hasCompleteToolPolicyEnvelope({
          ...current,
          resolvedPolicy: legacyPolicy,
        }),
      ).toBe(false)
    },
  )

  it('fails closed when runtime classifier output is asynchronous or privileged', async () => {
    for (const classify of [
      (() => Promise.resolve({})) as unknown as NonNullable<ToolDef['classify']>,
      (() => ({
        isReadOnly: true,
        isDestructive: false,
        replay: 'safe',
        requiresApproval: 'never',
        approvalScopes: [],
        executionDomain: 'host-native-action',
      })) as NonNullable<ToolDef['classify']>,
      ...(['isConcurrencySafe', 'isOpenWorld'] as const).map(
        (field) =>
          (() => ({
            isReadOnly: true,
            isDestructive: false,
            [field]: true,
            replay: 'safe',
            requiresApproval: 'never',
            approvalScopes: [],
          })) as NonNullable<ToolDef['classify']>,
      ),
    ]) {
      const registry = new ToolRegistry()
      registry.add(dynamic(classify), provenance)
      const tool = registry.resolve('classified_workspace')
      if (!tool) throw new Error('missing tool')
      expect(() => resolveValidatedToolCallPolicy(tool, {})).toThrow(/classify:/)
    }
  })

  it.each(['isConcurrencySafe', 'isOpenWorld'] as const)(
    'binds Core-derived %s into the definition fingerprint',
    (field) => {
      const classify = () => ({
        isReadOnly: true,
        isDestructive: false,
        replay: 'safe' as const,
        requiresApproval: 'never' as const,
        approvalScopes: [],
      })
      const original = new ToolRegistry()
      original.add(dynamic(classify), provenance)
      const changed = new ToolRegistry()
      const changedDefinition = dynamic(classify)
      changed.add(
        {
          ...changedDefinition,
          meta: { ...changedDefinition.meta, [field]: !changedDefinition.meta[field] },
        },
        provenance,
      )
      expect(original.resolve('classified_workspace')?.definitionFingerprint).not.toBe(
        changed.resolve('classified_workspace')?.definitionFingerprint,
      )
    },
  )

  it('snapshots registered metadata so caller mutation cannot drift policy away from its fingerprint', () => {
    const classify = () => ({
      isReadOnly: true,
      isDestructive: false,
      replay: 'safe' as const,
      requiresApproval: 'never' as const,
      approvalScopes: [],
    })
    const dynamicDefinition = dynamic(classify)
    const definition = {
      ...dynamicDefinition,
      meta: {
        ...dynamicDefinition.meta,
        costHint: { credits: 1 },
        paths: [{ arg: 'action', access: 'read' as const, nonWorkspaceSchemes: ['artifact'] }],
      },
    }
    const registry = new ToolRegistry()
    registry.add(definition, provenance)
    const registered = registry.resolve('classified_workspace')
    if (!registered) throw new Error('missing tool')
    const fingerprint = registered.definitionFingerprint
    definition.meta.isConcurrencySafe = true
    definition.meta.isOpenWorld = true
    definition.meta.costHint.credits = 999
    definition.meta.paths[0]!.arg = 'other'
    definition.meta.paths[0]!.nonWorkspaceSchemes.push('private')
    const afterMutation = registry.resolve('classified_workspace')
    if (!afterMutation) throw new Error('missing tool')
    const envelope = resolveValidatedToolCallPolicy(afterMutation, {})
    expect(afterMutation.definitionFingerprint).toBe(fingerprint)
    expect(envelope.definitionFingerprint).toBe(fingerprint)
    expect(envelope.resolvedPolicy).toMatchObject({ isConcurrencySafe: false, isOpenWorld: false })
    expect(afterMutation.meta.costHint).toEqual({ credits: 1 })
    expect(afterMutation.meta.paths).toEqual([
      { arg: 'action', access: 'read', nonWorkspaceSchemes: ['artifact'] },
    ])
    expect(Object.isFrozen(afterMutation.meta.paths?.[0])).toBe(true)
    const changed = new ToolRegistry()
    changed.add(definition, provenance)
    expect(changed.resolve('classified_workspace')?.definitionFingerprint).not.toBe(fingerprint)
    expect(Object.isFrozen(afterMutation.meta)).toBe(true)
    expect(Object.isFrozen(afterMutation.meta.costHint)).toBe(true)
  })
})
