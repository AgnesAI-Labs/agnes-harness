import { Type } from '@sinclair/typebox'
import { describe, expect, it } from 'vitest'
import {
  APPROVAL_SCOPE_PATTERN,
  checkResolvedToolCallPolicy,
  checkToolDef,
  checkToolMeta,
  MAX_APPROVAL_SCOPES,
  resolveToolCallPolicy,
  TOOL_DESCRIPTION_MAX_LENGTH,
  TOOL_META_KEYS,
  TOOL_NAME_PATTERN,
  TOOL_PARAMETERS_MAX_BYTES,
  TOOL_PARAMETERS_MAX_DEPTH,
  TOOL_POLICY_VERSION_PATTERN,
  type ToolDef,
} from '../src/index.js'

const fullMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe',
  costHint: undefined,
  deferLoading: undefined,
  requiresApproval: undefined,
} as const

describe('checkToolMeta (explicit safety keys, optional hints)', () => {
  it('accepts omitted optional hints and validates declared fields', () => {
    expect(checkToolMeta(fullMeta)).toEqual({ ok: true })
    const resultPolicy = { volatility: 'transient', rereadCost: 'unavailable', evidenceFields: ['code'] }
    expect(checkToolMeta({ ...fullMeta, resultPolicy }).ok).toBe(true)
    expect(checkToolMeta({ ...fullMeta, resultPolicy: { ...resultPolicy, maxAgeMs: -1 } }).ok).toBe(false)
    expect(checkToolMeta({ ...fullMeta, resultPolicy: { ...resultPolicy, evidenceFields: [42] } }).ok).toBe(
      false,
    )
    for (const invalidArgumentLimit of [1, 2, 5])
      expect(checkToolMeta({ ...fullMeta, invalidArgumentLimit }).ok).toBe(true)
    for (const invalidArgumentLimit of [0, 6, 1.5, '2', null])
      expect(checkToolMeta({ ...fullMeta, invalidArgumentLimit }).ok).toBe(false)
    expect(checkToolMeta({ ...fullMeta, modelVisible: false, requiresImageInput: true })).toEqual({
      ok: true,
    })
    expect(checkToolMeta({ ...fullMeta, modelVisible: 'no' }).ok).toBe(false)
    expect(checkToolMeta({ ...fullMeta, requiresImageInput: 'yes' }).ok).toBe(false)
    expect(checkToolMeta({ ...fullMeta, commandArg: 'command' }).ok).toBe(true)
    for (const commandArg of ['', 'a.b', 1]) expect(checkToolMeta({ ...fullMeta, commandArg }).ok).toBe(false)
    const outward = { ...fullMeta, isOpenWorld: true, requiresApproval: 'always', outward: true }
    expect(checkToolMeta(outward)).toEqual({ ok: true })
    expect(checkToolMeta({ ...outward, outward: 'yes' }).ok).toBe(false)
    // An outward tool says it reaches the network and that each call needs approval.
    expect(checkToolMeta({ ...outward, isOpenWorld: false }).ok).toBe(false)
    expect(checkToolMeta({ ...outward, requiresApproval: undefined }).ok).toBe(false)
    expect(
      checkToolMeta({
        ...fullMeta,
        paths: [{ arg: 'file', access: 'read', default: '.', nonWorkspaceSchemes: ['artifact'] }],
      }),
    ).toEqual({ ok: true })
    expect(TOOL_META_KEYS).toEqual([
      'isReadOnly',
      'isDestructive',
      'isConcurrencySafe',
      'isOpenWorld',
      'replay',
    ])
  })
  it.each(
    [
      null,
      [{ arg: 'file', access: 'execute' }],
      [{ arg: '__proto__', access: 'read' }],
      [
        { arg: 'file', access: 'read' },
        { arg: 'file', access: 'write' },
      ],
      [{ arg: 'file', access: 'read', default: '' }],
      [{ arg: 'file', access: 'read', nonWorkspaceSchemes: ['bad://'] }],
      [{ arg: 'file', access: 'read', typo: true }],
    ].map((paths) => [paths]),
  )('rejects invalid path declarations %j', (paths) => {
    expect(checkToolMeta({ ...fullMeta, paths }).ok).toBe(false)
  })
  it('rejects a missing required safety key', () => {
    const { isReadOnly: _d, ...noDefer } = fullMeta
    const r = checkToolMeta(noDefer)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problems).toEqual(['missing key: isReadOnly'])
  })
  it('rejects wrong value domains', () => {
    const r = checkToolMeta({
      ...fullMeta,
      replay: 'maybe',
      isReadOnly: 'yes',
      requiresApproval: 'sometimes',
    })
    expect(r.ok).toBe(false)
    if (!r.ok)
      expect(r.problems).toEqual([
        'isReadOnly: expected boolean',
        'replay: expected safe | never | idempotent',
        'requiresApproval: expected never | destructive | always | undefined',
      ])
  })
  it('rejects costHint shapes the type would not allow', () => {
    // costHint feeds the budget estimate and this is the only runtime gate it passes through.
    // The shape is { credits?: number; wallMs?: number } | undefined, so arrays, wrong value
    // types and misspelled keys all have to be caught here.
    const bad = (costHint: unknown) => {
      const r = checkToolMeta({ ...fullMeta, costHint })
      return r.ok ? [] : r.problems
    }
    expect(bad([])).toEqual(['costHint: expected { credits?: number; wallMs?: number } | undefined'])
    expect(bad(null)).toEqual(['costHint: expected { credits?: number; wallMs?: number } | undefined'])
    expect(bad(3)).toEqual(['costHint: expected { credits?: number; wallMs?: number } | undefined'])
    expect(bad({ credits: 'lots' })).toEqual(['costHint.credits: expected finite number | undefined'])
    expect(bad({ wallMs: Number.NaN })).toEqual(['costHint.wallMs: expected finite number | undefined'])
    expect(bad({ credit: 5 })).toEqual(['costHint: unknown key credit'])
    // Legal shapes still pass: either key may be absent or explicitly undefined.
    expect(checkToolMeta({ ...fullMeta, costHint: {} })).toEqual({ ok: true })
    expect(checkToolMeta({ ...fullMeta, costHint: { credits: 1.5, wallMs: 200 } })).toEqual({ ok: true })
    expect(checkToolMeta({ ...fullMeta, costHint: { credits: undefined } })).toEqual({ ok: true })
  })
  it('rejects non-objects', () => {
    expect(checkToolMeta(null).ok).toBe(false)
    expect(checkToolMeta('x').ok).toBe(false)
  })
  it('preserves legacy static metadata compatibility even for contradictory safety flags', () => {
    expect(checkToolMeta({ ...fullMeta, isDestructive: true })).toEqual({ ok: true })
  })
  it('rejects presentational metadata combined with a destructive or open-world effect', () => {
    const destructive = checkToolMeta({
      ...fullMeta,
      isReadOnly: false,
      isDestructive: true,
      isPresentational: true,
    })
    expect(destructive.ok).toBe(false)
    if (!destructive.ok)
      expect(destructive.problems).toEqual(['isPresentational/isDestructive: cannot both be true'])
    const openWorld = checkToolMeta({
      ...fullMeta,
      isReadOnly: false,
      isOpenWorld: true,
      isPresentational: true,
    })
    expect(openWorld.ok).toBe(false)
    if (!openWorld.ok)
      expect(openWorld.problems).toEqual(['isPresentational/isOpenWorld: cannot both be true'])
    const wrong = checkToolMeta({ ...fullMeta, isPresentational: 'yes' })
    expect(wrong.ok).toBe(false)
    if (!wrong.ok) expect(wrong.problems).toEqual(['isPresentational: expected boolean | undefined'])
    expect(checkToolMeta({ ...fullMeta, isReadOnly: false, isPresentational: true })).toEqual({ ok: true })
  })
})

describe('checkResolvedToolCallPolicy', () => {
  const policy = {
    isReadOnly: false,
    isDestructive: true,
    replay: 'never',
    requiresApproval: 'destructive',
    approvalScopes: ['cua:click:background'],
  } as const

  it('accepts the exact dynamic safety-policy shape', () => {
    expect(checkResolvedToolCallPolicy(policy)).toEqual({ ok: true })
    expect(APPROVAL_SCOPE_PATTERN.test('cua:click:background')).toBe(true)
    expect(APPROVAL_SCOPE_PATTERN.test(`A${'x'.repeat(63)}`)).toBe(true)
    expect(APPROVAL_SCOPE_PATTERN.test(`A${'x'.repeat(64)}`)).toBe(false)
    expect(APPROVAL_SCOPE_PATTERN.test('1cua:click')).toBe(false)
  })

  it('rejects invalid scopes, duplicate scopes, contradictory flags, and unknown privilege fields', () => {
    const r = checkResolvedToolCallPolicy({
      ...policy,
      isReadOnly: true,
      approvalScopes: ['cua:click:background', 'bad scope', 'cua:click:background'],
      executionDomain: 'host-computer-use',
    })
    expect(r.ok).toBe(false)
    if (!r.ok)
      expect(r.problems).toEqual([
        'isReadOnly/isDestructive: cannot both be true',
        'approvalScopes[1]: must be a restricted identifier',
        'approvalScopes[2]: duplicate scope cua:click:background',
        'unknown key: executionDomain',
      ])
  })

  it('rejects incomplete and wrong-domain policies', () => {
    const r = checkResolvedToolCallPolicy({
      isReadOnly: false,
      isDestructive: false,
      replay: 'sometimes',
      requiresApproval: undefined,
      approvalScopes: 'cua:capture',
    })
    expect(r.ok).toBe(false)
    if (!r.ok)
      expect(r.problems).toEqual([
        'replay: expected safe | never | idempotent',
        'requiresApproval: expected never | destructive | always',
        'approvalScopes: expected array',
      ])
  })
  it('rejects a presentational policy that is also destructive', () => {
    const r = checkResolvedToolCallPolicy({ ...policy, isPresentational: true })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problems).toEqual(['isPresentational/isDestructive: cannot both be true'])
    expect(
      checkResolvedToolCallPolicy({
        ...policy,
        isDestructive: false,
        requiresApproval: 'never',
        isPresentational: true,
      }),
    ).toEqual({ ok: true })
    const wrong = checkResolvedToolCallPolicy({
      ...policy,
      isDestructive: false,
      requiresApproval: 'never',
      isPresentational: 'yes',
    })
    expect(wrong.ok).toBe(false)
    if (!wrong.ok) expect(wrong.problems).toEqual(['isPresentational: expected boolean'])
  })
  it('enforces the bounded approval-scope collection', () => {
    const r = checkResolvedToolCallPolicy({
      ...policy,
      approvalScopes: Array.from({ length: MAX_APPROVAL_SCOPES + 1 }, (_, i) => `cua:item:${i}`),
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problems).toEqual(['approvalScopes: expected at most 16 items'])
  })
})

describe('checkToolDef', () => {
  const def = {
    name: 'sales_query',
    description: 'Query sales',
    parameters: Type.Object({ q: Type.String() }, { additionalProperties: false }),
    meta: fullMeta,
    execute: async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }),
  } satisfies ToolDef
  it('accepts a well-formed def and enforces prefix when given', () => {
    expect(checkToolDef(def)).toEqual({ ok: true })
    expect(checkToolDef(def, { prefix: 'sales_' })).toEqual({ ok: true })
    const r = checkToolDef(def, { prefix: 'erp_' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problems).toEqual(["name: must start with prefix 'erp_'"])
  })
  it.each([
    [32, 64, true],
    [33, 64, false],
    [1, 65, false],
  ] as const)('validates %i authentication fields of length %i', (count, length, ok) => {
    const properties = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        String(i).padStart(length, 'a'),
        Type.String({ 'x-agnes-authentication': true }),
      ]),
    )
    expect(checkToolDef({ ...def, parameters: Type.Object(properties) }).ok).toBe(ok)
  })
  it('rejects bad names, missing execute, bad meta', () => {
    expect(TOOL_NAME_PATTERN.test('9bad')).toBe(false)
    const r = checkToolDef({
      ...def,
      name: 'has-dash',
      execute: 'nope',
      meta: { ...fullMeta, replay: 'x' },
    })
    expect(r.ok).toBe(false)
    if (!r.ok)
      expect(r.problems).toEqual([
        'name: must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$',
        'execute: expected function',
        'meta.replay: expected safe | never | idempotent',
      ])
  })
  it('accepts a synchronous classifier with an explicit stable policy version', () => {
    const dynamic = {
      ...def,
      policyVersion: 'computer-use-v1',
      classify: (args: { q: string }) => ({
        isReadOnly: args.q === 'read',
        isDestructive: args.q !== 'read',
        replay: args.q === 'read' ? 'safe' : 'never',
        requiresApproval: args.q === 'read' ? 'never' : 'destructive',
        approvalScopes: args.q === 'read' ? [] : ['cua:click:background'],
      }),
    } satisfies ToolDef
    expect(TOOL_POLICY_VERSION_PATTERN.test(dynamic.policyVersion as string)).toBe(true)
    expect(checkToolDef(dynamic)).toEqual({ ok: true })
    expect(dynamic.classify?.({ q: 'read' })).toEqual({
      isReadOnly: true,
      isDestructive: false,
      replay: 'safe',
      requiresApproval: 'never',
      approvalScopes: [],
    })
    expect(resolveToolCallPolicy(dynamic, { q: 'write' })).toEqual({
      isReadOnly: false,
      isDestructive: true,
      isPresentational: false,
      replay: 'never',
      requiresApproval: 'destructive',
      approvalScopes: ['cua:click:background'],
    })
  })
  it('maps legacy static metadata to an equivalent resolved policy with no new scopes', () => {
    expect(resolveToolCallPolicy(def, { q: 'read' })).toEqual({
      isReadOnly: true,
      isDestructive: false,
      isPresentational: false,
      replay: 'safe',
      requiresApproval: 'never',
      approvalScopes: [],
    })
  })
  it('rejects a presentational classifier on an open-world tool', () => {
    const open = {
      ...def,
      meta: { ...fullMeta, isReadOnly: false, isOpenWorld: true },
      policyVersion: 'surface-v1',
      classify: () => ({
        isReadOnly: false,
        isDestructive: false,
        isPresentational: true,
        replay: 'never' as const,
        requiresApproval: 'never' as const,
        approvalScopes: [],
      }),
    } satisfies ToolDef
    expect(() => resolveToolCallPolicy(open, { q: 'read' })).toThrow(
      'isPresentational cannot combine with isDestructive or isOpenWorld',
    )
  })
  it('keeps presentational true only when static meta declares it', () => {
    const classify = () => ({
      isReadOnly: true,
      isDestructive: false,
      isPresentational: true,
      replay: 'safe' as const,
      requiresApproval: 'never' as const,
      approvalScopes: [] as string[],
    })
    const destructive = {
      ...def,
      meta: { ...fullMeta, isDestructive: true, isReadOnly: false, replay: 'never' },
      policyVersion: 'surface-v1',
      classify,
    } satisfies ToolDef
    expect(() => resolveToolCallPolicy(destructive, { q: 'read' })).toThrow(
      'isPresentational cannot combine with isDestructive or isOpenWorld',
    )
    const undeclared = {
      ...def,
      policyVersion: 'surface-v1',
      classify,
    } satisfies ToolDef
    expect(resolveToolCallPolicy(undeclared, { q: 'read' }).isPresentational).toBe(false)
    const declared = {
      ...def,
      meta: { ...fullMeta, isPresentational: true },
      policyVersion: 'surface-v1',
      classify,
    } satisfies ToolDef
    expect(resolveToolCallPolicy(declared, { q: 'read' }).isPresentational).toBe(true)
  })
  it('rejects classifier/version mismatches, invalid versions, and declared async classifiers', () => {
    const noVersion = checkToolDef({ ...def, classify: () => ({}) })
    expect(noVersion.ok).toBe(false)
    if (!noVersion.ok)
      expect(noVersion.problems).toEqual(['policyVersion: required when classify is present'])

    const noClassifier = checkToolDef({ ...def, policyVersion: 'v1' })
    expect(noClassifier.ok).toBe(false)
    if (!noClassifier.ok)
      expect(noClassifier.problems).toEqual(['policyVersion: must be omitted when classify is absent'])

    const invalidVersion = checkToolDef({ ...def, policyVersion: 'bad version', classify: () => ({}) })
    expect(invalidVersion.ok).toBe(false)
    if (!invalidVersion.ok)
      expect(invalidVersion.problems).toEqual(['policyVersion: must be a restricted identifier'])

    const numericVersion = checkToolDef({ ...def, policyVersion: '1', classify: () => ({}) })
    expect(numericVersion.ok).toBe(false)
    if (!numericVersion.ok)
      expect(numericVersion.problems).toEqual(['policyVersion: must be a restricted identifier'])

    const asyncClassifier = checkToolDef({
      ...def,
      policyVersion: 'v1',
      classify: async () => ({
        isReadOnly: true,
        isDestructive: false,
        replay: 'safe',
        requiresApproval: 'never',
        approvalScopes: [],
      }),
    })
    expect(asyncClassifier.ok).toBe(false)
    if (!asyncClassifier.ok)
      expect(asyncClassifier.problems).toEqual(['classify: expected synchronous function, received Promise'])
  })
  it('fails closed for Promise and invalid runtime classifier output', () => {
    const promiseDef = {
      ...def,
      policyVersion: 'v1',
      classify: () => Promise.resolve({}),
    } as unknown as typeof def
    expect(() => resolveToolCallPolicy(promiseDef, { q: 'read' })).toThrow(
      'classify: expected synchronous function, received Promise',
    )

    const privilegedDef = {
      ...def,
      policyVersion: 'v1',
      classify: () => ({
        isReadOnly: true,
        isDestructive: false,
        replay: 'safe',
        requiresApproval: 'never',
        approvalScopes: [],
        transportPhase: 'not_sent',
      }),
    } as unknown as typeof def
    expect(() => resolveToolCallPolicy(privilegedDef, { q: 'read' })).toThrow(
      'classify: invalid resolved policy: unknown key: transportPhase',
    )
  })
})

describe('checkToolDef bounds on what a model is shown', () => {
  const base = {
    name: 'sales_query',
    description: 'Query sales',
    parameters: Type.Object({ q: Type.String() }, { additionalProperties: false }),
    meta: fullMeta,
    execute: async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }),
  }
  const problems = (over: Record<string, unknown>): string[] => {
    const r = checkToolDef({ ...base, ...over })
    return r.ok ? [] : r.problems
  }
  /** A schema whose deepest value sits `depth` levels below the root (the root is depth 0). */
  const nested = (depth: number): Record<string, unknown> => {
    let value: unknown = 'leaf'
    for (let i = 0; i < depth; i++) value = { a: value }
    return { ...(value as Record<string, unknown>), type: 'object' }
  }
  /** `{"type":"object","description":"…"}` padded to exactly `bytes` UTF-8 bytes. */
  const sized = (bytes: number) => ({ type: 'object', description: 'x'.repeat(bytes - 34) })

  it('accepts a 4096-unit description and names the problem at 4097', () => {
    expect(problems({ description: 'd'.repeat(4096) })).toEqual([])
    expect(problems({ description: 'd'.repeat(4097) })).toEqual([
      'description: must be at most 4096 UTF-16 code units',
    ])
  })

  it('bounds the serialized parameter schema at 262144 bytes', () => {
    expect(new TextEncoder().encode(JSON.stringify(sized(262_145))).byteLength).toBe(262_145)
    expect(problems({ parameters: sized(262_144) })).toEqual([])
    expect(problems({ parameters: sized(262_145) })).toEqual([
      'parameters: serialized size must be at most 262144 bytes',
    ])
    expect(problems({ modelParameters: Type.Object({}) })).toEqual([])
    expect(problems({ modelParameters: undefined })).toEqual([])
    expect(problems({ modelParameters: null })).toEqual(['modelParameters: expected schema object'])
    expect(problems({ modelParameters: sized(262_145) })).toEqual([
      'modelParameters: serialized size must be at most 262144 bytes',
    ])
  })

  it('bounds parameter nesting at 32 with the root at depth 0', () => {
    expect(problems({ parameters: nested(32) })).toEqual([])
    expect(problems({ parameters: nested(33) })).toEqual(['parameters: nesting must be at most 32'])
    expect(problems({ modelParameters: nested(33) })).toEqual(['modelParameters: nesting must be at most 32'])
  })

  it('ignores symbol keys, so a TypeBox schema with its kind markers passes', () => {
    const schema = Type.Object({ q: Type.Optional(Type.String()) })
    expect(Object.getOwnPropertySymbols(schema).length).toBeGreaterThan(0)
    expect(problems({ parameters: { ...schema, [Symbol('extra')]: () => undefined } })).toEqual([])
    const shared = Type.String()
    expect(problems({ parameters: Type.Object({ a: shared, b: shared }) })).toEqual([])
  })

  it('reports a cyclic schema instead of overflowing the stack', () => {
    const cyclic: Record<string, unknown> = { type: 'object', properties: {} }
    ;(cyclic.properties as Record<string, unknown>).self = cyclic
    expect(problems({ parameters: cyclic })).toEqual(['parameters: must be acyclic JSON data'])
    expect(problems({ modelParameters: cyclic })).toEqual(['modelParameters: must be acyclic JSON data'])
  })

  it('reports a schema holding values JSON cannot carry', () => {
    expect(problems({ parameters: { type: 'object', properties: { q: undefined } } })).toEqual([
      'parameters: must be JSON data',
    ])
    expect(problems({ parameters: { type: 'object', examples: [undefined] } })).toEqual([
      'parameters: must be JSON data',
    ])
    expect(problems({ parameters: { type: 'object', default: Number.NaN } })).toEqual([
      'parameters: must be JSON data',
    ])
    expect(problems({ parameters: { type: 'object', format: () => 'x' } })).toEqual([
      'parameters: must be JSON data',
    ])
    expect(problems({ parameters: { type: 'object', default: new Date(0) } })).toEqual([
      'parameters: must be JSON data',
    ])
    const accessor = Object.defineProperty({ type: 'object' }, 'title', { get: () => 't', enumerable: true })
    expect(problems({ parameters: accessor })).toEqual(['parameters: must be JSON data'])
  })

  it('exports the bounds it enforces', () => {
    expect(TOOL_DESCRIPTION_MAX_LENGTH).toBe(4096)
    expect(TOOL_PARAMETERS_MAX_BYTES).toBe(262_144)
    expect(TOOL_PARAMETERS_MAX_DEPTH).toBe(32)
  })
})

it('validates optional human presentation without changing safety metadata', () => {
  expect(
    checkToolMeta({ ...fullMeta, presentation: { title: 'Review', description: 'Read the selected record' } })
      .ok,
  ).toBe(true)
  for (const presentation of [
    { title: '', description: 'Read' },
    { title: 'Review' },
    [],
    { title: 'Review', description: 'Read', extra: true },
  ])
    expect(checkToolMeta({ ...fullMeta, presentation }).ok).toBe(false)
})
