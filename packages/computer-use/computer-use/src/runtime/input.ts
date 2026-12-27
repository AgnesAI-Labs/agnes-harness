import type { CuaOperation } from '@agnes/cua/protocol'
import type { ActionReviewPort } from '@agnes/extension-api/action-review'

type Input = Parameters<ActionReviewPort['prepare']>[3]
const secret = /密码|验证码|密钥|口令|password|passcode|secret|token|api.?key/i

export function editContent(op: CuaOperation, input: NonNullable<Input>) {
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
  if (
    !value.trim() ||
    Buffer.byteLength(value) > 4096 ||
    secret.test(input.text) ||
    secret.test(value) ||
    /[\p{C}\p{Zl}\p{Zp}]/u.test(value.replace(/[\n\u200d]/gu, ''))
  )
    return false
  return {
    sourceSeq: input.seq,
    fields: {
      kind: 'edit' as const,
      app: op.params.appHandle,
      window: op.params.windowId ?? null,
      source: 'user' as const,
      action: op.method === 'performAction' ? ('setValue' as const) : op.method,
      format: op.method === 'paste' ? (op.params.format ?? 'text') : 'text',
      content: value,
    },
  }
}

export type EditPreview = Exclude<ReturnType<typeof editContent>, false | undefined>
