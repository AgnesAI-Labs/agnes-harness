export type Phase = 'IDLE' | 'CALIBRATING' | 'ACTIVE' | 'FROZEN' | 'EXPORTED' | 'ABORTED' | 'REFUSED'
export type Operation = 'ping' | 'begin' | 'end' | 'export' | 'abort'
export type Request = {
  v: 1
  nonce: string
  windowId: string
  seq: number
  op: Operation
  sentMs: number
  foregroundClosed?: boolean
}
export const validNonce = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{32,64}$/.test(v)
export function parseRequest(value: unknown): Request | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const r = value as Record<string, unknown>
  if (
    Object.keys(r).some(
      (k) => !['v', 'nonce', 'windowId', 'seq', 'op', 'sentMs', 'foregroundClosed'].includes(k),
    ) ||
    r.v !== 1 ||
    !validNonce(r.nonce) ||
    !validNonce(r.windowId) ||
    !Number.isSafeInteger(r.seq) ||
    (r.seq as number) < 1 ||
    (r.seq as number) > 16 ||
    !['ping', 'begin', 'end', 'export', 'abort'].includes(String(r.op)) ||
    typeof r.op !== 'string' ||
    typeof r.sentMs !== 'number' ||
    !Number.isFinite(r.sentMs) ||
    r.sentMs < 0 ||
    r.sentMs > Number.MAX_SAFE_INTEGER ||
    (r.foregroundClosed !== undefined && typeof r.foregroundClosed !== 'boolean')
  )
    return undefined
  return r as Request
}
/** One original population. Replay reconstructs phase, never replays side effects or ACK timestamps. */
export class WindowProtocol {
  private phase: Phase = 'IDLE'
  private seq = 0
  private pre = 0
  private post = 0
  private realBegin = false
  private realEnd = false
  private reason: string | null = null
  constructor(
    readonly nonce: string,
    readonly windowId: string,
  ) {
    if (!validNonce(nonce) || !validNonce(windowId)) this.refuse('invalid-identity')
  }
  refuse(reason: string) {
    this.phase = 'REFUSED'
    this.reason ??= reason
  }
  apply(value: unknown, replay = false) {
    const r = parseRequest(value)
    const fail = (reason: string) => {
      this.refuse(reason)
      return { accepted: false, ack: false, effect: 'none' as const, reason }
    }
    if (!r || r.nonce !== this.nonce || r.windowId !== this.windowId) return fail('invalid-command')
    if (r.seq !== this.seq + 1 || ['REFUSED', 'ABORTED', 'EXPORTED'].includes(this.phase))
      return fail('invalid-sequence-or-terminal')
    let next = this.phase
    if (r.op === 'abort') next = 'ABORTED'
    else if (r.op === 'ping') {
      if (this.phase === 'IDLE' || this.phase === 'CALIBRATING') {
        if (++this.pre > 4) return fail('pre-ping-bound')
        next = 'CALIBRATING'
      } else if (this.phase === 'FROZEN' && r.foregroundClosed === true) {
        if (++this.post > 4) return fail('post-ping-bound')
      } else return fail('ping-phase')
    } else if (r.op === 'begin' && (this.phase === 'IDLE' || this.phase === 'CALIBRATING')) next = 'ACTIVE'
    else if (r.op === 'end' && this.phase === 'ACTIVE') next = 'FROZEN'
    else if (
      r.op === 'export' &&
      this.phase === 'FROZEN' &&
      r.foregroundClosed === true &&
      this.realBegin &&
      this.realEnd
    )
      next = 'EXPORTED'
    else if (r.op === 'export' && replay && this.phase === 'FROZEN' && r.foregroundClosed === true)
      next = 'EXPORTED'
    else return fail('operation-phase-or-boundary')
    this.seq = r.seq
    this.phase = next
    if (!replay && r.op === 'begin') this.realBegin = true
    if (!replay && r.op === 'end') this.realEnd = true
    return {
      accepted: true,
      ack: !replay && r.op !== 'abort',
      effect: replay ? ('none' as const) : r.op,
      reason: null,
    }
  }
  snapshot() {
    return {
      phase: this.phase,
      seq: this.seq,
      realBegin: this.realBegin,
      realEnd: this.realEnd,
      reason: this.reason,
    }
  }
}
