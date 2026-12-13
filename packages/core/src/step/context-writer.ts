import {
  type Candidate,
  type CommitResult,
  type CompactionTicket,
  type CompactionWriter,
  classifyCompactionTicket,
  type DiscardReason,
  type FrozenBasis,
  type FrozenPlan,
  ticketId,
} from '@agnes/core-common/context-pipeline'
import { defaultIds } from '@agnes/core-common/ids'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import { historyPending } from '@agnes/core-ledger'
import { contextRecallEnabled } from '../request/context-history.js'
import type { SessionImpl } from './session.js'

type PreparedCommit = {
  append(check: () => void): Promise<number>
  published(seq: number): Promise<void>
}
type Adoption = (candidate: Candidate) => Promise<PreparedCommit | DiscardReason>
class Discard extends Error {
  constructor(readonly reason: DiscardReason) {
    super(reason)
  }
}

export function contextConfigHash(s: SessionImpl) {
  return sha256Hex(
    canonicalJson([
      s.preset,
      contextRecallEnabled(s),
      s.d.log.contextIdentity?.metadata.contextPipeline ?? null,
    ]),
  )
}

/** A lane has one foreground issuer for the lifetime of this open, independent of runId. */
export class SessionCompactionWriter implements CompactionWriter {
  readonly writerEpoch = defaultIds().nonce()
  private seq = 0
  private authority?: { epoch: string; current(): boolean }

  observeAuthority(epoch: string, current: () => boolean) {
    this.authority = { epoch, current }
  }
  private slot?: { ticket: CompactionTicket; adopt?: Adoption } | undefined
  constructor(private readonly session: SessionImpl) {}

  private stale(basis: FrozenBasis, issueSeq: number) {
    const s = this.session
    return classifyCompactionTicket(
      { ...basis, logicalId: '', issueSeq },
      {
        session: s.key,
        incarnation: s.d.log.contextIdentity?.incarnation ?? '',
        lane: s.lane,
        writerEpoch: this.writerEpoch,
        latestIssueSeq: this.seq,
        abortRevision: s.contextAbortRevision,
        admittedInputStamp: s.admittedInputStamp,
        replaceGeneration: s.d.surface.replaceGeneration,
        authEpoch: this.authority?.current() ? this.authority.epoch : '',
        configHash: contextConfigHash(s),
        closed: s.closingOrClosed || s.d.log.isClosed,
      },
    )
  }

  issue(plan: Omit<FrozenPlan, 'ticket'>, basis: FrozenBasis, logicalId: string): FrozenPlan {
    if (this.session.restoringAdmissions) throw new CoreError('E_CAS', 'inbox history is being restored')
    const reason = this.stale(basis, this.seq)
    if (reason || !logicalId) throw new CoreError('E_CAS', 'context plan is no longer current', { reason })
    const ticket = Object.freeze({
      ...structuredClone(basis),
      range: Object.freeze({ ...basis.range }),
      logicalId,
      issueSeq: ++this.seq,
    })
    this.slot = { ticket }
    return { ...structuredClone(plan), ticket }
  }

  assertCurrent(ticket: CompactionTicket) {
    const reason = this.stale(ticket, ticket.issueSeq)
    if (reason || this.slot?.ticket !== ticket)
      throw new CoreError('E_CAS', 'compaction authorization expired', { reason })
  }

  /** A discarded proposal may return to the inbox only when a new admission alone revoked it. */
  supersededByInput(ticket: CompactionTicket) {
    const s = this.session
    return (
      !this.slot &&
      ticket.admittedInputStamp < s.admittedInputStamp &&
      ticket.baseUpto < s.latestAdmissionSeq &&
      !!ticket.authEpoch &&
      // Compare every other field with the live head. Never reissue or adopt this ticket.
      !this.stale({ ...ticket, admittedInputStamp: s.admittedInputStamp }, ticket.issueSeq)
    )
  }

  bind(ticket: CompactionTicket, adopt: Adoption) {
    if (this.slot?.ticket === ticket) this.slot.adopt = adopt
  }

  revoke() {
    this.slot = undefined
  }

  async tryCommit(input: Candidate, beforeAdopt?: () => Promise<boolean>): Promise<CommitResult> {
    const s = this.session
    const ticket = input.ticket
    const id = ticketId(ticket)
    const lookup = () => s.d.log.contextReplaceSeq(ticket.incarnation, ticket.lane, id)
    const checked = () => {
      const stale = this.stale(ticket, ticket.issueSeq)
      if (stale) throw new Discard(stale)
      if (!this.slot || canonicalJson(ticket) !== canonicalJson(this.slot.ticket)) throw new Discard('stale')
    }
    if (s.d.log.isClosed) return { kind: 'discarded', reason: 'closed' }
    const prior = lookup()
    if (prior !== undefined) return { kind: 'applied', replaceSeq: prior }
    try {
      checked()
      const adopt = this.slot?.adopt
      if (!adopt) return { kind: 'discarded', reason: 'unsafe' }
      const candidate = structuredClone(input)
      for (let retry = 0; ; retry++) {
        checked()
        const prepared = await adopt(candidate)
        if (typeof prepared === 'string') return { kind: 'discarded', reason: prepared }
        checked()
        if (beforeAdopt) {
          // Observe only a viable adoption, once even when the append needs history verification.
          const allowed = await beforeAdopt()
          beforeAdopt = undefined
          checked()
          if (!allowed) return { kind: 'discarded', reason: 'unsafe' }
        }
        try {
          const seq = await prepared.append(checked)
          if (this.slot?.ticket.issueSeq === ticket.issueSeq) this.revoke()
          await prepared.published(seq)
          return { kind: 'applied', replaceSeq: seq }
        } catch (err) {
          if (err instanceof CoreError && err.code === 'E_CAS') {
            const winner = lookup()
            if (winner !== undefined) return { kind: 'applied', replaceSeq: winner }
          }
          if (retry || !historyPending(err)) throw err
        }
        await s.d.log.fullVerified()
        const winner = lookup()
        if (winner !== undefined) return { kind: 'applied', replaceSeq: winner }
      }
    } catch (err) {
      if (err instanceof Discard) {
        const winner = !s.d.log.isClosed && lookup()
        return typeof winner === 'number'
          ? { kind: 'applied', replaceSeq: winner }
          : { kind: 'discarded', reason: err.reason }
      }
      throw err
    }
  }
}
