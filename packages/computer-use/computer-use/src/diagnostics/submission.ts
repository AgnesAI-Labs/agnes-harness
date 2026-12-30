import { createHmac } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import {
  accessFor,
  approvalFor,
  type Commit,
  digest,
  type Ready,
  type RuntimePorts,
  type SendEvidence,
  type SendFacts,
} from '@agnes/cua'
import type { CuaOperation } from '@agnes/cua/protocol'
import type { Call } from '@agnes/cua-contract'
import type { ApprovalPreview } from '../runtime/desktop-approval.js'

type Message = {
  account: string
  recipient: string
  recipientKind: 'person' | 'group'
  content: string
  contentRevision: number
}
export type SampleDraft = Message & {
  nonce: string
  attachments: 0
  kind: 'outward'
  appIdentity: string
  submit: string
  baseline: number
  focusRevision: number
  unique: boolean
  plainTextOnly: boolean
  complete: boolean
}
export type SampleInboxEntry = SampleDraft & {
  actionId: string
  effectId: string
  operationId: string
  seq: number
  proof: 'accepted' | 'final_rejection' | 'local_echo'
  mayStillSend: boolean
}
export interface SampleSubmissionOptions {
  key: Uint8Array
  current(call: Call, identity: string, revision: number): boolean
  expected(call: Call): Readonly<Message> | undefined
  inspect(
    call: Call,
    operation: CuaOperation,
    signal: AbortSignal,
  ): Promise<SampleDraft | { kind: 'local' | 'unknown' }>
  readInbox(
    call: Call,
    operation: CuaOperation,
    signal: AbortSignal,
    origin: { operationId: string; targetDigest: string; argumentDigest: string },
  ): Promise<readonly SampleInboxEntry[]>
}
type Write = Extract<Ready, { kind: 'write' }>
type Pending = {
  op: CuaOperation
  revision: number
  target: string
  card: ReturnType<typeof card>
  evidence: SendEvidence
  envelope: string
  reviews: Map<
    string,
    { subjectRevision: string; operationId: string; expires: number; summary: string; decision?: string }
  >
  commit?: Commit
  checked?: boolean
  until: number
}
function check(value: unknown): asserts value {
  if (!value) throw Error('STALE_REVIEW')
}
function text(s: string) {
  return typeof s === 'string' && s.length <= 1024 && s.trim() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s)
}
function counter(n: number) {
  return Number.isSafeInteger(n) && n >= 0
}
// Reject extensions until both the independent intent and the approval card
// understand them. Hashing an unreviewed quote does not authorize sending it.
function exactFields(value: object, keys: readonly string[]) {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}
const messageFields = ['account', 'recipient', 'recipientKind', 'content', 'contentRevision']
function card(d: SampleDraft, request: CuaOperation) {
  check(
    exactFields(d, [
      ...messageFields,
      'nonce',
      'attachments',
      'kind',
      'appIdentity',
      'submit',
      'baseline',
      'focusRevision',
      'unique',
      'plainTextOnly',
      'complete',
    ]) &&
      'elementId' in request.params &&
      (request.method === 'invoke' ||
        (request.method === 'performAction' &&
          request.params.action === 'AXPress' &&
          !('argument' in request.params)) ||
        (request.method === 'click' &&
          (request.params.clickCount ?? 1) === 1 &&
          (request.params.mouseButton ?? 'left') === 'left' &&
          !request.params.modifiers?.length &&
          request.params.holdMs === undefined)) &&
      text(d.nonce) &&
      d.attachments === 0 &&
      text(d.submit) &&
      d.submit === request.params.elementId &&
      text(d.appIdentity) &&
      text(d.account) &&
      text(d.recipient) &&
      text(d.content) &&
      (d.recipientKind === 'person' || d.recipientKind === 'group') &&
      d.unique === true &&
      d.complete === true &&
      d.plainTextOnly === true &&
      counter(d.focusRevision) &&
      counter(d.contentRevision) &&
      d.contentRevision > 0 &&
      counter(d.baseline),
  )
  return {
    app: d.appIdentity,
    account: d.account,
    kind: d.recipientKind,
    recipient: d.recipient,
    content: d.content,
    version: d.contentRevision,
    attachments: d.attachments,
    action: request.method,
  }
}

const unknown: SendFacts = {
  sameAction: false,
  uniqueMatch: false,
  conflicting: true,
  proof: 'none',
  mayStillSend: true,
}

// This decorator cannot dispatch. Core owns the decision and the original
// verifyCommit checks the issued permit. The runtime still owns invokeOnce.
export function createSampleSubmission(options: SampleSubmissionOptions) {
  check(options.key.byteLength >= 32)
  const key = Buffer.from(options.key)
  const pending = new Map<string, Pending>()
  const expiry = new Set<NodeJS.Timeout>()
  const used = new Set<string>()
  let closed = false
  function mac(field: string, value: unknown) {
    return createHmac('sha256', key).update(field).update(digest(value)).digest('hex')
  }
  function message(m: Message) {
    return {
      account: mac('account', m.account),
      destinationDigest: mac('destination', [m.recipientKind, m.recipient]),
      contentDigest: mac('content', m.content),
      contentRevision: m.contentRevision,
    }
  }
  function live(call: Call, p: Pending) {
    check(!closed && Date.now() < p.until && options.current(call, p.card.app, p.revision))
  }

  function summary(call: Call, r: Write) {
    const p = pending.get(digest(call))
    check(
      p &&
        !p.commit &&
        r.subject.risk === 'outward' &&
        r.approval === approvalFor(call.permissionMode, r.subject.risk, p.op) &&
        equal(p.evidence, r.subject.evidence) &&
        p.target === r.subject.targetDigest &&
        r.method === p.op.method &&
        !p.reviews.has(r.reviewId) &&
        p.reviews.size < 16,
    )
    live(call, p)
    const summary = 'Mac · 外发消息 · 仅可在本机核对后提交一次 · ' + mac('preview', [call, r])
    p.reviews.set(r.reviewId, {
      subjectRevision: r.subjectRevision,
      operationId: r.operationId,
      expires: Date.parse(r.expiresAt),
      summary,
    })
    return summary
  }
  function preview(
    call: Call,
    ready: { reviewId: string; subjectRevision: string; planRevision: string; summary: string },
    decision: { id: string; revision: number; expires: number },
  ): ApprovalPreview {
    const p = pending.get(digest(call))
    const row = p?.reviews.get(ready.reviewId)
    check(
      p?.card &&
        !p.commit &&
        call.permissionMode === 'step' &&
        row &&
        !row.decision &&
        text(decision.id) &&
        decision.revision === 1 &&
        decision.expires > Date.now() &&
        decision.expires <= row.expires &&
        row.subjectRevision === ready.subjectRevision &&
        ready.planRevision === ready.subjectRevision &&
        row.summary === ready.summary,
    )
    live(call, p)
    row.decision = decision.id
    row.expires = decision.expires
    return { ...decision, summary: row.summary, fields: { ...p.card } }
  }

  function sameEnvelope(row: SampleInboxEntry, evidence: SendEvidence) {
    const { actionId, effectId, operationId, seq, proof, mayStillSend, ...draft } = row
    return mac('fields', draft) === evidence.fieldsDigest
  }

  function settle(
    rows: readonly SampleInboxEntry[],
    commit: Commit,
    e: SendEvidence,
    envelope: string,
  ): SendFacts {
    // A consumed app/nonce cannot belong to a second action, even if all
    // three operation identifiers differ. Equal text alone is unrelated.
    const related = rows.filter(
      (r) =>
        r.actionId === commit.actionId ||
        r.operationId === commit.operationId ||
        r.effectId === commit.effectId ||
        mac('envelope', [r.appIdentity, r.nonce]) === envelope,
    )
    const r = related[0]
    if (
      !r ||
      related.length !== 1 ||
      !sameEnvelope(r, e) ||
      r.actionId !== commit.actionId ||
      r.operationId !== commit.operationId ||
      r.effectId !== commit.effectId ||
      !counter(r.seq) ||
      r.seq <= Number(e.baseline) ||
      typeof r.mayStillSend !== 'boolean' ||
      !['accepted', 'final_rejection', 'local_echo'].includes(r.proof) ||
      !equal(message(r), {
        account: e.account,
        destinationDigest: e.destinationDigest,
        contentDigest: e.contentDigest,
        contentRevision: e.contentRevision,
      })
    )
      return unknown
    return {
      sameAction: true,
      uniqueMatch: true,
      conflicting: false,
      proof: r.proof,
      mayStillSend: r.mayStillSend,
    }
  }

  function wrap(base: RuntimePorts): RuntimePorts {
    async function authorized(call: Call, p: Pending, signal: AbortSignal) {
      live(call, p)
      const grant = await base.readGrant(call, p.card.app, signal)
      signal.throwIfAborted()
      check(
        accessFor(call.permissionMode, p.card.app, grant, call.session) === 'granted' &&
          grant.revision === p.revision &&
          grant.access === 'granted' &&
          grant.scope.readModes.includes('ax'),
      )
      live(call, p)
    }
    return {
      ...base,
      async verifySubject(call, op, signal) {
        const facts = await base.resolveTarget(call, op, signal)
        const expected = options.expected(call)
        if (!expected) return base.verifySubject(call, op, signal)
        check(!closed && facts.strong && facts.identity && facts.way === 'background')
        const grant = await base.readGrant(call, facts.identity, signal)
        check(
          accessFor(call.permissionMode, facts.identity, grant, call.session) === 'granted' &&
            options.current(call, facts.identity, grant.revision),
        )
        const d = structuredClone(await options.inspect(call, op, signal))
        check(
          d.kind === 'outward' && d.appIdentity === facts.identity && equal(message(d), message(expected)),
        )
        const fields = card(d, op)
        const evidence = {
          ...message(d),
          submit: d.submit,
          fieldsDigest: mac('fields', d),
          baseline: String(d.baseline),
        }
        const envelope = mac('envelope', [d.appIdentity, d.nonce])
        const id = digest(call)
        let p = pending.get(id)
        if (!p) {
          check(pending.size < 1024 && !used.has(envelope))
          p = {
            op: structuredClone(op),
            revision: grant.revision,
            target: facts.targetDigest,
            card: fields,
            evidence,
            envelope,
            reviews: new Map(),
            until: Date.now() + 30000,
          }
          pending.set(id, p)
          const timer = setTimeout(() => {
            pending.delete(id)
            expiry.delete(timer)
          }, 30000)
          expiry.add(timer)
          timer.unref()
        }
        check(
          equal(p.op, op) &&
            equal(p.evidence, evidence) &&
            facts.targetDigest === p.target &&
            (!used.has(envelope) || !!p.commit),
        )
        await authorized(call, p, signal)
        return {
          kind: 'matched',
          subject: {
            risk: 'outward',
            targetDigest: p.target,
            scopeDigest: mac('scope', [call, op, p.revision, evidence]),
            effects: [op.method, 'outward'],
            evidence,
          },
        }
      },
      async verifyCommit(call, commit, signal) {
        await base.verifyCommit(call, commit, signal)
        const p = pending.get(digest(call))
        if (!p) {
          check(!options.expected(call))
          return
        }
        await authorized(call, p, signal)
        const review = p.reviews.get(commit.reviewId)
        check(
          review &&
            !p.commit &&
            review.expires > Date.now() &&
            review.subjectRevision === commit.subjectRevision &&
            review.operationId === commit.operationId &&
            (call.permissionMode === 'app' || (!!review.decision && review.decision === commit.decisionId)),
        )
        const keys = [
          p.envelope,
          'op:' + commit.operationId,
          'action:' + commit.actionId,
          'effect:' + commit.effectId,
        ]
        check(used.size < 65536 && keys.every((k) => !used.has(k)))
        for (const key of keys) used.add(key)
        p.commit = structuredClone(commit)
        p.until = Math.min(p.until, review.expires)
      },
      async verifySubmission(call, evidence, operationId, signal) {
        const p = pending.get(digest(call))
        check(p?.commit && !p.checked && equal(evidence, p.evidence) && p.commit.operationId === operationId)
        p.checked = true
        const commit = p.commit
        await authorized(call, p, signal)
        const active = AbortSignal.any([
          signal,
          AbortSignal.timeout(Math.max(0, Math.min(5000, p.until - Date.now()))),
        ])
        active.throwIfAborted()
        const interrupted = new Promise<never>((_, reject) =>
          active.addEventListener('abort', () => reject(Error('VERIFY_REQUIRED')), { once: true }),
        )
        const rows = await Promise.race([
          interrupted,
          options.readInbox(call, structuredClone(p.op), active, {
            operationId,
            targetDigest: p.target,
            argumentDigest: digest(p.op),
          }),
        ])
        await authorized(call, p, active)
        return settle(rows, commit, evidence, p.envelope)
      },
    }
  }
  return {
    wrap,
    summary,
    preview,
    close() {
      closed = true
      for (const timer of expiry) clearTimeout(timer)
      expiry.clear()
      pending.clear()
      used.clear()
      key.fill(0)
    },
  }
}
