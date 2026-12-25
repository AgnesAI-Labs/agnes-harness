import type { CuaOperation } from '@agnes/cua/protocol'
import type { ActionReviewPort } from '@agnes/extension-api/action-review'

type Input = Parameters<ActionReviewPort['prepare']>[3]
const secret = /密码|验证码|密钥|口令|password|passcode|secret|token|api.?key/i

// Only a positive command may supply literal bytes. Match the instruction
// outside the quotation marks so a negative phrase in the body stays literal.
function directEdit(prefix: string) {
  const lead = prefix.trim().replace(/^(?:请|please\b)\s*/iu, '')
  if (!lead) return true
  if (
    /[不没未勿莫别禁否]|避免|拒绝|停止|取消|仅|只|示例|例子|例如|假设|如果|是否|能否|可能|可以吗|演示|测试一下|\b(?:no|not|never|without|avoid|example|if|unless|only)\b|n['’]t/iu.test(
      lead,
    )
  )
    return false
  return lead
    .split(/(?:[，,、]|然后|随后|接着|并且|并)/u)
    .every(
      (part) =>
        !part.trim() ||
        /^(?:打开|启动|切换到|新建|创建|在|向|往|使用|用)[\p{L}\p{N} ._-]+$/u.test(part.trim()),
    )
}

// Accept a quoted value or one short word at the end of the instruction. Never derive content
// from a tool argument, control label, retrieved context or an earlier turn.
export function approvedBody(input: Input) {
  if (
    !input ||
    !Number.isSafeInteger(input.seq) ||
    input.seq <= 0 ||
    submissionRequest(input) ||
    secret.test(input.text)
  )
    return
  // A suffix alone also matches negations and examples. Require a standalone
  // instruction, and never substitute an assistant draft for a rejected paste.
  const paste = /^(?:请?粘贴|(?:please\s+)?paste\b)\s*(?:「([^「」]+)」|“([^“”]+)”|"([^"]+)")[。.]?$/iu.exec(
    input.text.trim(),
  )
  const typing =
    /(?:输入|填入|写入|\btype\s+)\s*(?:「([^「」]+)」|“([^“”]+)”|"([^"]+)"|([\p{L}\p{N}]{1,32}))[。.]?\s*$/iu.exec(
      input.text,
    )
  const m = paste ?? typing
  if (!paste) {
    const instruction = typing ? input.text.slice(0, typing.index) : input.text
    if (/(?:输入|填入|写入|粘贴|\b(?:type|paste)\b|[「」“”"])/iu.test(instruction)) return
    if (typing) {
      if (!directEdit(instruction)) return
    } else {
      // A visible draft can be proposed only for a composition request.
      // An ambiguous literal, pasted content or read-only task has no fallback.
      const compose = /(?:撰写|创作|起草|写|\b(?:write|compose|draft)\b)/iu.exec(instruction)
      if (
        !compose ||
        !directEdit(instruction.slice(0, compose.index)) ||
        /[不没未勿莫别禁否?？]|示例|例如|避免|\b(?:not|never|without|example|if)\b|n['’]t/iu.test(
          instruction.slice(compose.index),
        )
      )
        return
    }
  }
  const quoted = m?.slice(1).find(Boolean)
  const draft = input.draft
  const source = quoted
    ? { text: quoted, seq: input.seq }
    : draft && Number.isSafeInteger(draft.seq) && draft.seq > input.seq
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

// A visible proposal supplies bytes for a private preview, never consent.
// Keep the actual source sequence internal. Explicit text takes precedence.
export function textBody(op: CuaOperation, input: NonNullable<Input>) {
  // Preflight every string argument before opening a session. The provider
  // must independently confirm the replacement before a preview can be issued.
  if (
    op.method !== 'paste' &&
    op.method !== 'typeText' &&
    op.method !== 'setValue' &&
    op.method !== 'performAction'
  )
    return
  const value =
    op.method === 'performAction'
      ? op.params.argument
      : op.method === 'setValue'
        ? op.params.value
        : op.params.text
  if (typeof value !== 'string') return
  const body = approvedBody(input)
  if (!body || body.paste !== (op.method === 'paste') || body.value !== value) return false
  return {
    sourceSeq: body.sourceSeq,
    fields: {
      kind: 'edit' as const,
      app: op.params.appHandle,
      window: op.params.windowId ?? null,
      source: body.sourceSeq === input.seq ? ('user' as const) : ('proposal' as const),
      action: op.method === 'performAction' ? ('setValue' as const) : op.method,
      format: op.method === 'paste' ? (op.params.format ?? 'text') : 'text',
      content: body.value,
    },
  }
}

export type TextBody = Exclude<ReturnType<typeof textBody>, false | undefined>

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

export type GeometryTarget = Readonly<{ device: string; desktop: string; app: string }>

// One guard spans the owner's application rows and native reconnects. Only
// direct geometry changes on disjoint app targets have a bounded overlap test.
export function writeGuard() {
  const unresolved = new Set<{ session: string; geometry: GeometryTarget | undefined }>()
  function allowed(session: string, geometry?: GeometryTarget) {
    if (unresolved.size >= 256) return false
    for (const prior of unresolved) {
      if (prior.session !== session) continue
      const target = prior.geometry
      if (
        !geometry ||
        !target ||
        geometry.device !== target.device ||
        geometry.desktop !== target.desktop ||
        geometry.app === target.app
      )
        return false
    }
    return true
  }
  return {
    allowed,
    begin(session: string, geometry?: GeometryTarget) {
      if (!allowed(session, geometry)) throw Error('VERIFY_REQUIRED')
      // Stay session-wide while in flight or without a trusted cleanup result.
      const attempt = { session, geometry: undefined }
      unresolved.add(attempt)
      return (outcome: 'settled' | 'unresolved') => {
        if (!unresolved.delete(attempt)) return
        if (outcome === 'unresolved') unresolved.add({ session, geometry })
      }
    },
  }
}
