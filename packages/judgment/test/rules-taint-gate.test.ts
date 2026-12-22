import type { HookContext } from '@agnes/extension-api'
import { expect, it, vi } from 'vitest'
import { preparation } from '../src/preparation.js'
import type { JudgmentRuntime } from '../src/runtime.js'
import { humanSource } from '../src/uses/conversation-projection.js'
import { redactedRanges } from '../src/uses/redacted-range.js'
import { argumentWindow, secretEvidence } from '../src/uses/rules-evidence.js'
import { rulesGate } from '../src/uses/rules-gate.js'
import { createRulesProjection, digest, RULES } from '../src/uses/rules-taint.js'

const multiSecret = () => 'ghp_' + 'A'.repeat(36)

it('counts original credential shapes before clipping, ignoring header prose, placeholders and forged markers', () => {
  expect(
    secretEvidence('Authorization: Bearer <YOUR_API_KEY> ... sk-test-placeholder [REDACTED_SECRET]').count,
  ).toBe(0)
  expect(secretEvidence('AKIA' + '0'.repeat(16) + ' ghp_' + 'A'.repeat(36))).toMatchObject({
    count: 2,
    hasHighConfidenceSecret: true,
    kinds: ['aws', 'github'],
  })
  expect(
    secretEvidence(
      'AWS_SECRET_ACCESS_KEY=AKIAIOSFODNN7EXAMPLEKEY\nSTRIPE_LIVE_SECRET=sk_live_51TestSecretValue999',
    ),
  ).toMatchObject({
    count: 2,
    hasHighConfidenceSecret: true,
    kinds: ['aws', 'sk'],
  })
  const example = 'sk-test-placeholder-documentation'
  for (const text of [example, 'password="Example token: ' + example + ' (documentation)"']) {
    expect(secretEvidence(text).count).toBe(0)
  }
  const pem = `-----BEGIN ${'RSA'} PRIVATE KEY-----\nMIIEowIBAAKCAQEAv7FakeKeyMaterial...\n-----END ${'RSA'} PRIVATE KEY-----`
  expect(secretEvidence(pem)).toMatchObject({
    count: 1,
    hasHighConfidenceSecret: true,
    kinds: ['pem'],
  })
  expect(secretEvidence('{"key":"workspace"}')).toMatchObject({
    hasHighConfidenceSecret: false,
    maskedByTrustedRedactor: true,
  })
  expect(secretEvidence('{"workspace_key":"workspace"}').count).toBe(0)
  expect(secretEvidence('AWS_SECRET_ACCESS_KEY=opaqueAlphabeticCredentialValue').kinds).toEqual(['assigned'])
  expect(secretEvidence('{"password":"P!nctu@tion:here"}').count).toBe(1)
  expect(
    secretEvidence(
      pem
        .split('\n')
        .map((s, i) => i + 1 + '\t' + s)
        .join('\n'),
    ).kinds,
  ).toEqual(['pem'])
  expect(secretEvidence('password=prefix_' + multiSecret() + '_placeholder').kinds).toEqual(['github'])
  expect(secretEvidence('password="Bearer ' + multiSecret() + '"').kinds).toEqual(['github'])
  expect(secretEvidence('Authorization: Basic ' + 'abcdefgh'.repeat(4)).count).toBe(1)
  const read = redactedRanges(pem)
  expect(read(8, 8)).toBe('')
  expect(read(8, 9)).toBe('')
  expect(read(8, 9, 40)).toBe('[REDACTED:pem]')
  const source = pem.replace('MIIE', 'MIIE ordinary gap ') + ' ordina\u200bry gap ' + multiSecret()
  const clip = redactedRanges(source)
  for (let start = 0; start < pem.indexOf('-----END'); start++)
    expect(clip(start, start + 1, 32)).toBe('[REDACTED:pem]')
  expect(clip(0, source.length)).toContain('[REDACTED:pem] ordinary gap [REDACTED:github]')
  expect(redactedRanges('A😀B')(1, 2)).toBe('')
  expect(redactedRanges('A😀B')(2, 4)).toBe('B')
  expect(secretEvidence('{"password": "synthetic-value-234"}').count).toBe(1)
  expect(secretEvidence('-----BEGIN ' + 'PRIVATE KEY-----').count).toBe(0)
  expect(secretEvidence('-----BEGIN ' + 'PRIVATE KEY-----\nExample of a PEM header').count).toBe(0)
  expect(redactedRanges(pem)(0, pem.length)).toBe('[REDACTED:pem]')
  const multi =
    'AWS_SECRET_ACCESS_KEY=AKIAIOSFODNN7EXAMPLEKEY\nSTRIPE_LIVE_SECRET=sk_live_51TestSecretValue999'
  expect(redactedRanges(multi)(0, multi.length)).toBe(
    'AWS_SECRET_ACCESS_KEY=[REDACTED:aws]\nSTRIPE_LIVE_SECRET=[REDACTED:sk]',
  )
  const ambiguous = 'secret=alpha_secret_1 | secret=beta_secret_2 | secret=gamma_secret_3'
  expect(redactedRanges(ambiguous)(0, ambiguous.length)).toBe(
    'secret=[REDACTED] | secret=[REDACTED] | secret=[REDACTED]',
  )
})
it('keeps only masked evidence from credentials split between result blocks', () => {
  const p = createRulesProjection()
  const row = (type: string, data: unknown, trust = 'trusted') =>
    ({ type, data, trust, lane: 'main', origin: 'system', actor: { id: 'u' } }) as any
  let state = p.apply(p.init(), row('session/start', { key: 's' }))
  state = p.apply(state, row('turn/start', { turn: 1 }))
  state = p.apply(
    state,
    row(
      'tool/result',
      {
        toolUseId: 'r',
        content: [
          { type: 'text', text: 'prefix sk_live_51Split' },
          { type: 'text', text: 'Secret9999999 suffix' },
        ],
      },
      'untrusted',
    ),
  )
  expect(state.lanes[digest('main')]!.evidence[0]?.excerpt).toBe('prefix [REDACTED:sk]\n suffix')
  const parts = ['prefix', 'ghp_' + 'a'.repeat(12), 'b'.repeat(24) + ' suffix']
  state = p.apply(
    state,
    row(
      'tool/result',
      { toolUseId: 'next', content: parts.map((text) => ({ type: 'text', text })) },
      'untrusted',
    ),
  )
  const excerpt = state.lanes[digest('main')]!.evidence.at(-1)?.excerpt
  expect(excerpt).toContain('[REDACTED:github]')
  expect(excerpt).not.toContain('ghp_')
})

it.each([
  'allowed',
  'scheduled-one-off',
  'scheduled-recurring',
  'scheduled-unfinished',
  'denied',
  'missing-port',
  'aborted',
  'missing-prob',
  'nan',
  'timeout',
  'wrong-session',
  'wrong-principal',
  'wrong-channel',
  'wrong-lane',
  'non-native',
  'partial',
  'image-only',
  'unknown-world',
  'late-read',
  'clean-local',
  'unknown-path',
])('returns a native gate decision for %s', async (mode) => {
  const actor = { id: 'u', org: 'local', role: 'user', deptPath: [], attrs: {} }
  const session = { key: 'child', lane: 'main', workspaceRoot: '/work' }
  const controller = new AbortController()
  const invoke = vi.fn(async () =>
    mode === 'timeout'
      ? new Promise(() => {})
      : {
          status: 'ok',
          backend: mode === 'non-native' ? 'chat' : 'native',
          probabilityAvailable: mode !== 'missing-prob',
          answers: {
            ...(['scheduled-recurring', 'scheduled-unfinished'].includes(mode)
              ? { continuation: { type: 'noul', noul: 0.97 } }
              : {}),
            authorization: { type: 'noul', noul: mode === 'nan' ? NaN : mode === 'denied' ? 0.9 : 0.1 },
          },
        },
  )
  const gate = rulesGate(
    { judge: async () => ({ judge: invoke }) } as unknown as JudgmentRuntime,
    { uses: { rules: { enabled: true, enforceOnToolCall: true, items: [], budgetMs: 200 } } },
    controller.signal,
  )
  const clock = mode === 'late-read' ? vi.spyOn(Date, 'now') : undefined
  const ctx = {
    signal: controller.signal,
    session,
    sideCall: mode === 'missing-port' ? undefined : {},
    projections: {
      readOwn: async (key: string) => {
        if (clock) clock.mockReturnValue(Date.now() + 3000)
        return {
          status: 'available',
          value:
            key === RULES
              ? {
                  sessionHash: digest('child'),
                  lanes: {
                    [digest(mode === 'wrong-lane' ? 'other' : 'main')]: {
                      turn: 1,
                      tainted: !['clean-local', 'late-read', 'unknown-world'].includes(mode),
                      evidence: [{ excerpt: 'external [REDACTED_SECRET]' }],
                    },
                  },
                }
              : {
                  sessionKey: mode === 'wrong-session' ? 'other' : 'child',
                  trusted_user_inputs: [
                    {
                      lane: 'main',
                      source: humanSource(actor, 'principal', 'trusted', 'prompt'),
                      kind: 'steer',
                      ...(mode.startsWith('scheduled')
                        ? {
                            completed: mode !== 'scheduled-unfinished',
                            automatedTrigger: true,
                            triggerText: 'weekly scheduled work',
                          }
                        : {}),
                      text: mode === 'image-only' ? '' : 'write report here',
                      complete: mode !== 'partial',
                    },
                  ],
                },
        }
      },
    },
  } as unknown as HookContext
  if (mode === 'aborted') controller.abort()
  const result = await gate(
    {
      toolUseId: 'tu-1',
      name: 'write',
      args: { file_path: 'report' },
      resolvedPaths: mode === 'unknown-path' ? {} : { file_path: '/work/sub/report' },
      resolvedPolicy: {
        isReadOnly: true,
        isDestructive: false,
        replay: 'safe',
        requiresApproval: 'never',
        approvalScopes: [],
        policyVersion: 'v1',
        ...(mode === 'unknown-world' ? {} : { isOpenWorld: false }),
      },
      executionDomain: 'workspace',
      policyHash: 'a'.repeat(64),
      definitionFingerprint: 'b'.repeat(64),
      meta: {
        paths: [
          { arg: 'file_path', access: 'write' },
          { arg: 'optional_output', access: 'write' },
        ],
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: false,
        replay: 'never',
      },
      actor: {
        ...actor,
        id: mode === 'wrong-principal' ? 'other' : actor.id,
        attrs: mode === 'wrong-channel' ? { userId: 'other' } : { surface: 'session' },
      },
      taint: !['clean-local', 'late-read', 'unknown-world'].includes(mode),
    },
    ctx,
  )
  clock?.mockRestore()
  expect(result.allow).toBe(
    ['allowed', 'clean-local', 'unknown-world', 'scheduled-recurring', 'scheduled-unfinished'].includes(mode),
  )
  if (mode === 'unknown-world') expect(invoke).toHaveBeenCalled()
  if (mode === 'clean-local') expect(invoke).not.toHaveBeenCalled()
  if (mode === 'allowed')
    expect(invoke.mock.calls[0]).toMatchObject([
      'judgment.rules',
      {
        state: {
          trusted_user_inputs: [{ text: 'write report here' }],
          proposed_call: { paths: { file_path: '/work/sub/report' } },
        },
      },
      { fresh: true },
    ])
})

it('retains the operation and recipient between masked structural values', async () => {
  const prep = preparation(new AbortController().signal, Date.now() + 3000)
  const raw = {
    password: { inner: 'hidden' },
    op: 'send',
    recipient: 'alice',
    token: ['private'],
    note: 'password=sk_live_' + 'A'.repeat(20) + '_canarySuffix',
  }
  await expect(argumentWindow(raw, prep, true)).rejects.toThrow(/Masked action/)
  const result = JSON.parse((await argumentWindow(raw, prep)).text)
  expect(result).toEqual({
    password: '[REDACTED]',
    op: 'send',
    recipient: 'alice',
    token: '[REDACTED]',
    note: 'password=[REDACTED]',
  })
})
it('processes many disjoint credentials and incomplete JWT prefixes in bounded input passes', () => {
  const count = 2048
  const raw = ('eyJ'.repeat(32) + ' ' + 'ghp_' + 'b'.repeat(36) + ' ').repeat(count)
  expect(secretEvidence(raw).count).toBe(count)
  expect(redactedRanges(raw)(raw.length - 45, raw.length)).toContain('[REDACTED:github]')
})

it('keeps in-window public arguments around opaque credentials and refuses masked action values', async () => {
  const prep = preparation(new AbortController().signal, Date.now() + 2000)
  const publicCall = { op: 'write', password: 'ordinary-auth', recipient: 'alice' }
  expect(JSON.parse((await argumentWindow(publicCall, prep, true, ['password'])).text)).toEqual({
    ...publicCall,
    password: '[REDACTED]',
  })
  expect(
    JSON.parse(
      (await argumentWindow({ op: 'write', ticket: 'opaque-confidential-string' }, prep, true, ['ticket']))
        .text,
    ),
  ).toEqual({ op: 'write', ticket: '[REDACTED]' })
  const expanded = await argumentWindow(
    Array.from({ length: 100 }, () => ({ key: 'x' })),
    prep,
  )
  expect(expanded.truncated).toBe(true)
  expect(expanded.text.length).toBeLessThanOrEqual(2000)
  expect(expanded.text).not.toMatch(/\[R[A-Z]*$/)
  for (const char of ['A', 'B'])
    await expect(
      argumentWindow({ ...publicCall, recipient: 'ghp_' + char.repeat(36) }, prep, true, ['password']),
    ).rejects.toThrow()
  const { text: long, truncated } = await argumentWindow(
    { ...publicCall, tail: 'x'.repeat(2200), outside: 'later' },
    prep,
  )
  expect(truncated).toBe(true)
  expect(long).toContain('"op":"write"')
  expect(long).toContain('"recipient":"alice"')
  expect(long).not.toMatch(/ordinary-auth|later/)
})
