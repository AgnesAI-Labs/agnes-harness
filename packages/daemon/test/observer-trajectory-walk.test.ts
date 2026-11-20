import type { EventEnvelope, ObserverGrant } from '@agnes/protocol'
import { expect, it } from 'vitest'
import {
  attributeTrajectoryRow,
  createTrajectoryWalk,
  trajectoryAttribution,
  trajectoryContextDigest,
  trajectoryExclusion,
} from '../src/supervisor/observer-trajectory-walk.js'

const grant: ObserverGrant = {
  channel: 'trajectory',
  destinationId: 'fixture',
  streamId: 'stream',
  epoch: 1,
  grantCut: 3,
  policyRevision: 1,
  rulesDigest: 'a'.repeat(64),
  rulesEventSeq: 1,
  continuityId: '00000000-0000-4000-8000-000000000000',
}
const privacy = { memory: false, privateRoots: ['/private/root'] }
let seq = 0
const event = (type: string, data: unknown, origin = 'system'): EventEnvelope =>
  ({
    seq: ++seq,
    ts: '2026-11-20T00:00:00.000Z',
    id: `event-${seq}`,
    actor: { id: 'owner', org: 'test', role: 'owner', deptPath: [], attrs: {} },
    type,
    data,
    lane: 'main',
    origin,
    trust: 'trusted',
  }) as unknown as EventEnvelope

it('attributes rows to logical turns started after the grant cut and keeps every older reference history', () => {
  seq = 0
  const rows = [
    event('session/start', {}),
    event('turn/start', { turn: 1, trigger: 'prompt' }),
    event('effect/intent', { effectId: 'old', kind: 'inference', replay: 'safe' }),
    // Grant cut (3): the old turn is still in progress.
    event('assistant/message', { content: [], stopReason: 'end_turn' }),
    event('turn/end', { reason: 'completed' }),
    event('turn/start', { turn: 2, trigger: 'prompt' }),
    event('effect/intent', { effectId: 'new', kind: 'inference', replay: 'safe' }),
    event('tool/call', { toolUseId: 'tool-new' }),
    event('turn/end', { reason: 'approval' }),
    event('cost/ledger', { effectId: 'new' }),
    event('tool/result', { toolUseId: 'tool-new' }),
    event('turn/start', { turn: 3, trigger: 'approval-resume', continues: { turn: 2 } }),
    event('cost/ledger', { effectId: 'old' }),
    event('effect/settled', { effectId: 'old', outcome: 'ok' }),
    event('turn/end', { reason: 'completed' }),
    event('turn/start', { turn: 4, trigger: 'prompt' }, 'model'),
    event('turn/end', { reason: 'completed' }),
    event('turn/start', { turn: 5, trigger: 'prompt' }),
    event('x/observer/revoke', {
      channel: 'trajectory',
      streamId: 'stream',
      destinationId: 'fixture',
      epoch: 2,
    }),
    event('turn/end', { reason: 'completed' }),
  ]
  const state = trajectoryAttribution(grant)
  const eligible = rows.filter((row) => row.seq > grant.grantCut && attributeTrajectoryRow(state, grant, row))
  // Turn 2, its late settlement, tool result and approval resume; never the old turn, an imported
  // start, or anything after the revoke ended the grant.
  expect(eligible.map((row) => row.seq)).toEqual([6, 7, 8, 9, 10, 11, 12, 15, 18])
  expect(trajectoryExclusion(rows[18]!)).toBe('control')
  expect(trajectoryExclusion(event('x/feedback/rating', {}))).toBe('feedback')
  expect(trajectoryExclusion(rows[5]!)).toBeNull()
})

it('selects first coverage, the latest execution target, and never crosses an uncovered taint boundary', () => {
  seq = 0
  const walk = createTrajectoryWalk({ grant, privacy, secrets: [], retain: [8] })
  const rows = [
    event('session/start', {}),
    event('user/message', { content: [{ type: 'text', text: 'before' }] }),
    event('user/message', { content: [{ type: 'text', text: 'cut' }] }),
    event('turn/start', { turn: 1, trigger: 'prompt' }),
    event('x/observer/prepared', { channel: 'usage' }),
    event('turn/end', { reason: 'completed' }),
    event('turn/start', { turn: 2, trigger: 'prompt' }),
    event('user/message', { content: [{ type: 'text', text: 'read /private/root/notes.txt' }] }),
    event('turn/end', { reason: 'completed' }),
  ]
  for (const row of rows) walk.apply(row, String(row.seq).padStart(64, '0'))
  expect(walk.first?.seq).toBe(4)
  expect(walk.latest).toEqual({ seq: 9, digest: '9'.padStart(64, '0') })
  // Private-root access taints from row 8: coverage before it stops at the last earlier execution.
  expect(walk.taintSeq).toBe(8)
  expect(walk.target(3)).toEqual({ seq: 7, digest: '7'.padStart(64, '0') })
  expect(walk.target(7)).toEqual({ seq: 9, digest: '9'.padStart(64, '0') })
  expect(walk.target(9)).toBeUndefined()
  expect(walk.tainted(7)).toBe(false)
  expect(walk.tainted(9)).toBe(true)
  expect(walk.retained(8)).toBeDefined()
  expect(() => walk.apply(event('turn/start', {}), null)).not.toThrow()
  expect(() => walk.apply({ ...rows[0]!, seq: 99 }, null)).toThrow('trajectorySourceOrderInvalid')
  const context = (tainted: boolean, secrets: string[]) =>
    trajectoryContextDigest({ rulesDigest: grant.rulesDigest, privacy, tainted, secrets })
  expect(context(false, ['b', 'a'])).toBe(context(false, ['a', 'b']))
  expect(context(true, [])).not.toBe(context(false, []))
  expect(context(false, ['a'])).not.toContain('a'.repeat(8))
})
