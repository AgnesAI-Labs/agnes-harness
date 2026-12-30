import { randomBytes } from 'node:crypto'
import { createRuntime } from '@agnes/cua'
import type { Call } from '@agnes/cua-contract'
import { proof, syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, onTestFinished } from 'vitest'
import { createSampleSubmission, type SampleDraft, type SampleInboxEntry } from './submission.js'

const signal = new AbortController().signal
const request = {
  method: 'invoke',
  params: { appHandle: 'app', windowId: 'window', snapshotId: 'obs', elementId: 'submit' },
} as const
function fixture(
  permissionMode: Call['permissionMode'] = 'step',
  content = 'Hello, world!',
  recipientKind: SampleDraft['recipientKind'] = 'person',
) {
  const call = { ...syntheticCall, permissionMode }
  const { state, ports, helper, clock } = syntheticDesktop(call)
  const draft: SampleDraft = {
    kind: 'outward',
    nonce: 'synthetic',
    attachments: 0,
    appIdentity: 'signed-editor',
    account: 'sender',
    recipient: 'recipient-42',
    recipientKind,
    unique: true,
    content,
    contentRevision: 2,
    baseline: 25,
    submit: 'submit',
    focusRevision: 3,
    plainTextOnly: true,
    complete: true,
  }
  const host = {
    draft,
    active: true,
    reads: 0,
    onRead: undefined as ((abort: AbortSignal) => Promise<void>) | undefined,
    inbox: [] as SampleInboxEntry[],
    revokeDuringRead: false,
    deliver: false,
    narrowDuringRead: false,
  }
  const gate = createSampleSubmission({
    key: randomBytes(32),
    current: () => host.active,
    expected: () => ({
      account: 'sender',
      recipient: 'recipient-42',
      recipientKind,
      content,
      contentRevision: 2,
    }),
    inspect: async () => host.draft,
    readInbox: async (_, __, abort) => {
      host.reads++
      await host.onRead?.(abort)
      if (host.revokeDuringRead) host.active = false
      if (host.narrowDuringRead && state.grant.access === 'granted')
        state.grant = { ...state.grant, scope: { ...state.grant.scope, readModes: [] } }
      return host.inbox
    },
  })
  const runtime = createRuntime(gate.wrap(ports), helper, undefined, clock.now)
  onTestFinished(() => {
    gate.close()
    return runtime.close()
  })
  async function prepare(override?: 'covered' | 'outward_once') {
    const r = await runtime.prepare(call, request, signal)
    if (r.kind !== 'write') throw Error(r.kind)
    const summary = gate.summary(call, override ? { ...r, approval: override } : r)
    const commit = proof(r, call)
    if (r.approval === 'covered') delete commit.decisionId
    const decision = { id: 'human', revision: 1, expires: Date.now() + 10000 }
    const ready = { ...r, planRevision: r.subjectRevision, summary }
    const preview = () => gate.preview(call, ready, decision)
    const row: SampleInboxEntry = {
      ...host.draft,
      seq: 26,
      operationId: commit.operationId,
      actionId: commit.actionId,
      effectId: commit.effectId,
      proof: 'accepted',
      mayStillSend: false,
    }
    return { row, commit, preview, ready, invoke: () => runtime.invokeOnce(call, commit, signal) }
  }
  return { state, host, prepare, call }
}

it.each([
  ['app', 'outward_once'],
  ['step', 'covered'],
] as const)('rejects mismatched approval in %s mode', async (mode, approval) => {
  const { prepare, state } = fixture(mode)
  await expect(prepare(approval)).rejects.toThrow('STALE_REVIEW')
  expect(state.operations).toHaveLength(0)
})

it.each(['app', 'step'] as const)('requires fresh independent evidence in %s mode', async (mode) => {
  const { prepare, state } = fixture(mode, '机密正文')
  const { ready, row, preview, invoke } = await prepare()
  expect(JSON.stringify(ready)).not.toContain('机密正文')
  if (mode === 'step') {
    expect(preview().fields.content).toBe('机密正文')
    expect(preview).toThrow()
  }
  await expect(invoke()).rejects.toThrow('VERIFY_REQUIRED')
  await expect(invoke()).rejects.toThrow()
  expect(state.operations).toEqual([request])
  expect(row.seq).toBe(26)
})
it.each([
  'confirmed',
  'conflict',
  'echo',
  'revoked',
  'narrowed',
  'later send',
  'stale sequence',
  'other recipient',
  'wrong action',
])('verifies a single submission with %s readback', async (scenario) => {
  const { prepare, state, host } = fixture()
  const { row, preview, invoke } = await prepare()
  preview()
  if (scenario === 'echo') row.proof = 'local_echo'
  if (scenario === 'later send') row.mayStillSend = true
  if (scenario === 'stale sequence') row.seq = 25
  if (scenario === 'other recipient') row.recipient = 'other'
  if (scenario === 'wrong action') row.actionId = 'other'
  host.inbox.push(row)
  if (scenario === 'conflict') host.inbox.push(row)
  host.revokeDuringRead = scenario === 'revoked'
  host.narrowDuringRead = scenario === 'narrowed'
  if (scenario === 'confirmed') await expect(invoke()).resolves.toEqual({ dispatched: true })
  else await expect(invoke()).rejects.toThrow()
  expect(host.reads).toBe(1)
  expect(state.operations).toHaveLength(1)
})
it.each(['unseen', 'substituted', 'changed', 'nonunique', 'incomplete', 'weak', 'replayed'])(
  'does not dispatch on %s approval',
  async (scenario) => {
    const { prepare, state, host } = fixture()
    if (scenario === 'nonunique') host.draft.unique = false
    if (scenario === 'incomplete') host.draft.complete = false
    if (scenario === 'weak') state.facts.strong = false
    if (['nonunique', 'incomplete', 'weak'].includes(scenario)) await expect(prepare()).rejects.toThrow()
    else {
      const { preview, invoke, commit } = await prepare()
      if (scenario !== 'unseen') preview()
      if (scenario === 'substituted') commit.decisionId = 'other'
      if (scenario === 'changed') host.draft.content = 'changed'
      if (scenario === 'replayed') {
        const second = await prepare()
        second.preview()
        await expect(second.invoke()).rejects.toThrow()
      }
      await expect(invoke()).rejects.toThrow()
    }
    expect(state.operations).toHaveLength(scenario === 'replayed' ? 1 : 0)
  },
)
