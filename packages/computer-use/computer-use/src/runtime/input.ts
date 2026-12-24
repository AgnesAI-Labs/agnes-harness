import type { ActionReviewPort } from '@agnes/extension-api/action-review'

type Input = Parameters<ActionReviewPort['prepare']>[3]
const secret = /密码|验证码|密钥|口令|password|passcode|secret|token|api.?key/i

// Accept a quoted value or one short word at the end of the instruction. Never derive content
// from a tool argument, control label, retrieved context or an earlier turn.
export function approvedBody(input: Input) {
  if (!input || submissionRequest(input) || secret.test(input.text)) return
  // A suffix alone also matches negations and examples. Require a standalone
  // instruction, and never substitute an assistant draft for a rejected paste.
  const paste = /^(?:请?粘贴|(?:please\s+)?paste\b)\s*(?:「([^「」]+)」|“([^“”]+)”|"([^"]+)")[。.]?$/iu.exec(
    input.text.trim(),
  )
  if (!paste && /(?:粘贴|\bpaste\b)\s*[「“"]/iu.test(input.text)) return
  const m =
    paste ??
    /(?:输入|填入|写入|\btype\s+)\s*(?:「([^「」]+)」|“([^“”]+)”|"([^"]+)"|([\p{L}\p{N}]{1,32}))[。.]?\s*$/iu.exec(
      input.text,
    )
  const quoted = m?.slice(1).find(Boolean)
  const draft = input.draft
  const source = quoted
    ? { text: quoted, seq: input.seq }
    : draft && draft.seq > input.seq
      ? draft
      : undefined
  if (!source) return
  const value = source.text
  if (
    value?.trim() &&
    Buffer.byteLength(value) <= 4096 &&
    !secret.test(value) &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(value.replace(/[\n\u200d]/gu, ''))
  )
    return { value, sourceSeq: source.seq, paste: !!paste }
}

// A negative guard only. Even an incomplete instruction must not turn an
// assistant draft into ordinary typing when the submit parser refuses it.
export function submissionRequest(input: Input) {
  return !!input && /^账号「[^」]*」向(?:个人|群聊)「[^」]*」发送/u.test(input.text.trimStart())
}

// A submission needs an independently specified destination and version.
// Never interpret a tool argument, UI text or model draft as permission to send.
export function submissionIntent(input: Input) {
  if (!input || secret.test(input.text)) return
  const match = /^账号「([^「」]+)」向(个人|群聊)「([^「」]+)」发送「([^「」]+)」版本([1-9]\d*)$/u.exec(
    input.text,
  )
  if (!match || input.draft) return
  const [, account, kind, recipient, content, version] = match
  if (!account || !recipient || !content || !Number.isSafeInteger(Number(version))) return
  return {
    account,
    recipient,
    content,
    contentRevision: Number(version),
    recipientKind: kind === '个人' ? ('person' as const) : ('group' as const),
  }
}

// The row outlives native connections. A lost receipt permits inspection, but
// further writes require another direct user message in the affected session.
export function writeGuard() {
  const unresolved = new Map<string, { seq: number }>()
  let pending: { session: string; seq: number; id: string } | undefined
  function allowed(session: string, seq: number) {
    const prior = unresolved.get(session)
    return prior ? seq > prior.seq : unresolved.size < 256
  }
  return {
    allowed,
    prepare(session: string, seq: number, id: string) {
      pending = undefined
      if (!allowed(session, seq)) return false
      pending = { session, seq, id }
      return true
    },
    begin(id: string) {
      const attempt = pending
      pending = undefined
      if (!attempt || attempt.id !== id) throw new Error('VERIFY_REQUIRED')
      const { session } = attempt
      unresolved.set(session, attempt)
      return () => {
        if (unresolved.get(session) === attempt) unresolved.delete(session)
      }
    },
  }
}
