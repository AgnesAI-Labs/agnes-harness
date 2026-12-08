/**
 * capability: client_api:inputInsertText
 *
 * 能力名：inputInsertText
 * 它做什么：把外部来源的文本插入指定会话的输入框草稿（不自动提交），并用修订号 CAS 防止覆盖用户正在编辑的内容。
 * 源码里的调用形态：客户端走 slash/input-insert-text 草稿事件；调用方带 sessionId / text / expectedRevision / leaseId，
 *   客户端以修订号 CAS 提交（提交成功回写新 revision），用户在异步期间改过草稿就返回 stale-revision 而不是覆盖；
 *   待插入文本带租约，120 秒无人领取即丢弃，浏览器插入后回 ACK。
 * 为什么现有插件面替代不了：ctx.tools 的返回值只进入模型上下文，改不到渲染进程的草稿状态；
 *   cordis.patch 只改插件装配；草稿内容与修订号只存在于客户端 store 里。
 *
 * 中文 summary：让外部来源的文本安全落入会话草稿而不自动提交，解决插件改不到草稿状态、又必须避免覆盖用户正在编辑内容的问题。
 */

export const name = 'client-api-input-insert-text'

export const inject = { optional: ['clientApi'] }

export interface ComposerDraft {
  text: string
  revision: number
}

export interface ComposerStore {
  read(sessionId: string): ComposerDraft | null
  commit(sessionId: string, expectedRevision: number, text: string): { revision: number }
  focus(sessionId: string): void
}

export type InsertTextReason =
  | 'ok'
  | 'empty-text'
  | 'too-large'
  | 'no-target'
  | 'stale-revision'
  | 'lease-expired'

export interface InsertTextRequest {
  sessionId: string
  text: string
  expectedRevision: number
  leaseId?: string
  leaseExpiresAt?: number
  source?: 'rider' | 'plugin' | 'external'
  separator?: string
}

export interface InsertTextResult {
  ok: boolean
  reason: InsertTextReason
  sessionId: string
  revision?: number
  currentRevision?: number
}

export interface InputInsertTextApi {
  readonly name: 'inputInsertText'
  insert(request: InsertTextRequest): InsertTextResult
  ack(leaseId: string, sessionId: string): void
}

export interface InsertOptions {
  maxBytes?: number
  now?(): number
}

export interface ClientApiRegistry {
  register(api: { name: string }): void
}

export interface ClientApiContext {
  clientApi?: ClientApiRegistry
  on?(event: 'dispose', handler: () => void): void
}

const DEFAULT_MAX_BYTES = 32 * 1024
const DEFAULT_SEPARATOR = '\n'

function utf8Length(text: string): number {
  let bytes = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else if (code <= 0xffff) bytes += 3
    else bytes += 4
  }
  return bytes
}

export function createInputInsertTextApi(store: ComposerStore, options: InsertOptions = {}): InputInsertTextApi {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const now = options.now ?? (() => Date.now())
  const acked = new Set<string>()

  const done = (sessionId: string, reason: InsertTextReason, revision?: number): InsertTextResult => {
    if (revision === undefined) return { ok: reason === 'ok', reason, sessionId }
    return { ok: reason === 'ok', reason, sessionId, revision }
  }

  return {
    name: 'inputInsertText',
    insert(request) {
      if (!request.text || request.text.trim().length === 0) {
        return done(request.sessionId, 'empty-text')
      }
      if (utf8Length(request.text) > maxBytes) {
        return done(request.sessionId, 'too-large')
      }
      if (typeof request.leaseExpiresAt === 'number' && request.leaseExpiresAt <= now()) {
        return done(request.sessionId, 'lease-expired')
      }
      if (request.leaseId && acked.has(request.leaseId)) {
        return done(request.sessionId, 'lease-expired')
      }
      const draft = store.read(request.sessionId)
      if (!draft) return done(request.sessionId, 'no-target')
      if (draft.revision !== request.expectedRevision) {
        return { ok: false, reason: 'stale-revision', sessionId: request.sessionId, currentRevision: draft.revision }
      }
      const separator = request.separator ?? DEFAULT_SEPARATOR
      const next = draft.text.length > 0 ? draft.text + separator + request.text : request.text
      const committed = store.commit(request.sessionId, request.expectedRevision, next)
      store.focus(request.sessionId)
      return done(request.sessionId, 'ok', committed.revision)
    },
    ack(leaseId, sessionId) {
      acked.add(leaseId)
      store.focus(sessionId)
    },
  }
}

export function apply(
  ctx: ClientApiContext,
  store: ComposerStore,
  options: InsertOptions = {},
): InputInsertTextApi {
  const api = createInputInsertTextApi(store, options)
  if (ctx.clientApi) ctx.clientApi.register(api)
  return api
}
