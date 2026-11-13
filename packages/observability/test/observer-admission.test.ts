import type { EventEnvelope, ObserverGrant } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { observerTurnAdmission } from '../src/observer-admission.js'

it('binds the first physical turn start and its immutable rules, never resume or late cost', () => {
  const grant: ObserverGrant = {
    channel: 'usage',
    destinationId: 'synthetic',
    streamId: 'stream',
    epoch: 1,
    grantCut: 100,
    policyRevision: 1,
    rulesDigest: 'a'.repeat(64),
    rulesEventSeq: 1,
    continuityId: 'witness',
  }
  const event = (seq: number, type: string, data: object) =>
    ({ seq, type, data, lane: 'main', origin: 'system', trust: 'trusted' }) as EventEnvelope
  const selected = [
    event(1, 'x/observer/rules', { rulesDigest: grant.rulesDigest }),
    event(2, 'x/observer/identity', { streamId: 'stream', rulesDigest: grant.rulesDigest, rulesEventSeq: 1 }),
    event(90, 'turn/start', { turn: 1, trigger: 'prompt' }),
    event(101, 'turn/start', { turn: 2, trigger: 'prompt' }),
    event(110, 'turn/start', { turn: 3, trigger: 'approval-resume', continues: { turn: 1, step: 1 } }),
    event(115, 'x/observer/rules-boundary', { rulesDigest: 'b'.repeat(64), effectiveAfterSeq: 114 }),
    event(120, 'cost/ledger', { turn: 3 }),
    event(121, 'turn/start', { turn: 4, trigger: 'prompt' }),
    event(130, 'turn/start', { turn: 5, trigger: 'approval-resume', continues: { turn: 3, step: 1 } }),
  ]
  const prefix = Array.from(
    { length: 130 },
    (_, index) => selected.find((row) => row.seq === index + 1) ?? event(index + 1, 'x/test/structural', {}),
  )
  expect(observerTurnAdmission(prefix, grant, 'main', 1)).toMatchObject({
    eligible: false,
    firstStartSeq: 90,
    rulesDigest: grant.rulesDigest,
  })
  expect(observerTurnAdmission(prefix, grant, 'main', 2)).toMatchObject({
    eligible: true,
    firstStartSeq: 101,
    rulesDigest: grant.rulesDigest,
  })
  expect(observerTurnAdmission(prefix, grant, 'main', 4)).toMatchObject({
    eligible: false,
    firstStartSeq: 121,
    rulesDigest: 'b'.repeat(64),
  })
  for (const physical of [3, 5])
    expect(observerTurnAdmission(prefix, grant, 'main', physical)).toMatchObject({
      eligible: false,
      firstStartSeq: 90,
      rulesDigest: grant.rulesDigest,
    })
  expect(observerTurnAdmission(prefix, { ...grant, streamId: 'copied' }, 'main', 2).eligible).toBe(false)
  const imported = prefix.map((row) =>
    row.seq === 90 ? { ...row, origin: 'import:agnes' as const, trust: 'untrusted' as const } : row,
  )
  expect(observerTurnAdmission(imported, grant, 'main', 3)).toMatchObject({
    eligible: false,
    firstStartSeq: 90,
  })
  expect(() =>
    observerTurnAdmission(
      prefix.filter((row) => row.seq !== 90),
      grant,
      'main',
      1,
    ),
  ).toThrow('observerSourceOrderInvalid')
  expect(() =>
    observerTurnAdmission(
      [
        ...prefix,
        event(131, 'turn/start', { turn: 6, trigger: 'approval-resume', continues: { turn: 999, step: 1 } }),
      ],
      grant,
      'main',
      6,
    ),
  ).toThrow('observerLogicalTurnRequired')
})
