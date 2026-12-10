import { randomUUID } from 'node:crypto'
import type { Handler, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { bindPermissionScope, reservePermissionTurn } from '@agnes/daemon-foundation/registry'
import { type ResumePermissionParams, rpcError } from '@agnes/protocol'
import type { LocalContext } from './methods/acp.js'
import type { SessionEntry } from './sessions.js'

const configurations = new WeakMap<object, Map<string, () => string | undefined>>()
export function checkPermissionConfiguration(conn: object, key: string, receipt: unknown) {
  const expected = configurations.get(conn)?.get(key)
  if ((expected || receipt !== undefined) && (typeof receipt !== 'string' || expected?.() !== receipt))
    throw rpcError('CAPABILITY_DENIED')
}

/** Bind at admission and release after exactly one prompt, including cancellation and disconnect. */
export function registerPermissionResume(
  ep: LocalEndpoint,
  cx: LocalContext,
  owner: (method: string, key: string) => void,
  feed: (entry: SessionEntry, replay: boolean) => unknown,
  prompt: (params: unknown, call: Parameters<Handler>[1], receipt: string) => Promise<unknown>,
) {
  bindPermissionScope(ep.conn, cx.registry.permissionScope ?? cx.registry)
  const configuring = new Map<string, () => string | undefined>()
  configurations.set(ep.conn, configuring)
  const admissionTtl = 60_000
  const ready = new Map<
    string,
    { receipt: string; expiresAt: number; start: () => void; close: () => Promise<void> }
  >()
  ep.register('_agnes/v1/session.resumePermission', async (params, call) => {
    const { sessionId: key, cwd, permission } = params as ResumePermissionParams
    if (call.conn.authKind !== 'local' || call.conn.credentialKind !== 'local')
      throw rpcError('CAPABILITY_DENIED')
    owner('session.resumePermission', key)
    if (cx.registry.get(key))
      throw rpcError('CAPABILITY_DENIED', { reason: 'permission resume requires a cold session' })
    const release = reservePermissionTurn(key, call.conn)
    const receipt = randomUUID()
    const deadline = new AbortController()
    const expiresAt = cx.clock() + admissionTtl
    const signal = AbortSignal.any([deadline.signal, call.signal])
    let acquiring: Promise<SessionEntry> | undefined
    let entry: SessionEntry | undefined
    let closing: Promise<void> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const disconnect = () => {
      deadline.abort()
      void close().catch(() => undefined)
    }
    const close = () => {
      if (closing) return closing
      clearTimeout(timer)
      call.signal.removeEventListener('abort', disconnect)
      ready.delete(key)
      configuring.delete(key)
      closing = Promise.resolve().then(async () => {
        entry ??= await acquiring?.catch(() => undefined)
        if (entry) {
          try {
            await cx.registry.close(key)
            if (!entry.fenced) await entry.session.close()
          } catch (error) {
            if (!entry.fenced) {
              try {
                await entry.session.close()
              } catch {
                if (!entry.fenced) {
                  closing = undefined
                  timer = setTimeout(disconnect, 1000).unref()
                  throw error
                }
              }
            }
          }
        }
        release()
      })
      return closing
    }
    configuring.set(key, () => undefined)
    timer = setTimeout(disconnect, admissionTtl).unref()
    call.signal.addEventListener('abort', disconnect, { once: true })
    const cancelled = new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(rpcError('CAPABILITY_DENIED')), { once: true }),
    )
    try {
      signal.throwIfAborted()
      const binding = await Promise.race([cx.workspaces.restoreBinding(key, cwd || undefined), cancelled])
      signal.throwIfAborted()
      acquiring = cx.registry.open({
        key,
        cwd: binding.canonicalRoot,
        binding,
        resumePermission: receipt,
        permission,
        historySignal: signal,
      })
      entry = await Promise.race([acquiring, cancelled])
      const [audit] = await Promise.race([
        entry.session.scan({ type: 'x/core/permission-resume', limit: 1, order: 'desc' }),
        cancelled,
      ])
      const data = audit?.data as { receipt?: string; to?: string } | undefined
      if (
        audit?.origin !== 'system' ||
        audit.trust !== 'trusted' ||
        !audit.ignorable ||
        data?.receipt !== receipt ||
        !['read-only', 'workspace-write', 'full-access'].includes(data.to ?? '') ||
        (permission !== 'default' && data.to !== permission)
      )
        throw rpcError('CAPABILITY_DENIED')
      owner('session.resumePermission', key)
      signal.throwIfAborted()
      if (cx.clock() >= expiresAt) throw rpcError('CAPABILITY_DENIED')
      feed(entry, false)
      configuring.set(key, () => {
        const pending = ready.get(key)
        return pending && pending.expiresAt > cx.clock() ? pending.receipt : undefined
      })
      ready.set(key, {
        receipt,
        expiresAt,
        close,
        start: () => clearTimeout(timer),
      })

      return { receipt }
    } catch {
      if (signal.aborted) void close().catch(() => undefined)
      else await close()
      throw rpcError('CAPABILITY_DENIED', { reason: 'requested permission could not be bound exclusively' })
    }
  })
  ep.register('_agnes/v1/session.promptWithPermission', async (params, call) => {
    const key = (params as { sessionId: string }).sessionId
    const finish = ready.get(key)
    const meta = (params as { _meta?: Record<string, { permissionReceipt?: unknown }> })._meta?.[
      'ai.agnes.harness'
    ]
    if (!finish || meta?.permissionReceipt !== finish.receipt)
      throw rpcError('CAPABILITY_DENIED', { reason: 'no permission-bound turn' })
    if (cx.clock() >= finish.expiresAt) {
      await finish.close()
      throw rpcError('CAPABILITY_DENIED', { reason: 'permission admission expired' })
    }
    ready.delete(key)
    finish.start()
    try {
      return await prompt(params, call, finish.receipt)
    } finally {
      await finish.close()
    }
  })
}
