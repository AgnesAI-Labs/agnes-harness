import type { Handler, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { MetaState } from '@agnes/daemon-foundation/local/meta'
import { notify } from '@agnes/daemon-foundation/rpc'
import { type EventEnvelope, rpcError } from '@agnes/protocol'
import { waitForHistoryOpen } from './history-open.js'
import type { Feed, LocalContext } from './methods/acp.js'
import { admitSessionEnvironment } from './methods/session-environment.js'
import { registerPermissionResume } from './permission-resume.js'
import { unfinishedNewSession } from './session-admission.js'
import type { SessionEntry } from './sessions.js'

/** ACP replay and window-based clients share exactly one execution admission path. */
export function registerSessionLoading(
  ep: LocalEndpoint,
  cx: LocalContext,
  feedFor: (entry: SessionEntry, replay?: boolean) => Feed,
  requireOwner: (method: string, sessionId: string) => void,
  throwSessionOpenRpcError: (error: unknown, sessionId: string) => never,
  permissionPrompt: Parameters<typeof registerPermissionResume>[4],
): void {
  const loading = new Map<string, Set<AbortController>>()
  const loadingIds = new WeakMap<AbortController, string>()
  ep.register('_agnes/v1/session.loadingCancel', async (params) => {
    const { sessionId, requestId } = params as { sessionId: string; requestId?: string }
    requireOwner('session.loadingCancel', sessionId)
    for (const controller of loading.get(sessionId) ?? [])
      if (requestId === undefined || loadingIds.get(controller) === requestId)
        controller.abort(new Error('session loading cancelled'))
    return {}
  })

  const loadSession =
    (replay: boolean): Handler =>
    async (params, call) => {
      const p = params as {
        sessionId: string
        cwd?: string
        additionalDirectories?: string[]
        requestId?: string
      }
      const method = replay ? 'session/load' : 'session.open'
      const meta = (params as { _meta?: Record<string, Record<string, unknown> | undefined> })._meta
      const environment = admitSessionEnvironment(
        meta?.['ai.agnes.harness']?.environment,
        call.conn,
        cx.sessionEnvironment,
        p.sessionId,
      )
      let recoverScheduledOwner = false
      try {
        requireOwner(method, p.sessionId)
      } catch (error) {
        // A committed scheduled source may outlive the daemon that reserved its owner. Only that
        // authenticated principal can finish admission; no missing/uncommitted source is adopted.
        const ownership = cx.sessionOwnership
        if (
          !ownership ||
          ownership.resolve(p.sessionId) ||
          !ownership.ownsNewReservation(p.sessionId, call.conn.principalId)
        )
          throw error
        const grant = await cx.workspaces.managedChatAuthority?.authorizeExisting(p.sessionId)
        if (grant?.source !== 'schedule') throw error
        recoverScheduledOwner = true
      }
      const controller = new AbortController()
      if (p.requestId !== undefined) loadingIds.set(controller, p.requestId)
      const signal = AbortSignal.any([call.signal, controller.signal])
      const pending = loading.get(p.sessionId) ?? new Set<AbortController>()
      pending.add(controller)
      loading.set(p.sessionId, pending)
      try {
        signal.throwIfAborted()
        // Creation can be interrupted after ownership activates. Only session/new has the
        // original preset, permission and prompt needed to finish that session.
        const unfinished =
          !recoverScheduledOwner && (await unfinishedNewSession(cx, p.sessionId, call.conn.principalId))
        signal.throwIfAborted()
        if (unfinished) throw rpcError('SESSION_NOT_FOUND', { sessionId: p.sessionId })
        // Only for a session the caller owns already; a live session reads it from its next command on.
        if (environment) {
          if (recoverScheduledOwner)
            throw rpcError('CAPABILITY_DENIED', {
              code: 'SESSION_ENVIRONMENT_DENIED',
              reason: 'session owner unavailable',
            })
          await cx.sessionEnvironment?.write(p.sessionId, environment)
        }
        let entry = cx.registry.get(p.sessionId)
        const wasOpen = entry !== undefined
        try {
          const binding = await cx.workspaces.restoreBinding(
            p.sessionId,
            p.cwd || undefined,
            p.additionalDirectories,
          )
          // Calling open for a live entry is intentional: both registries must reject a different
          // authority binding rather than ignoring it until the next restart.
          const onProgress = (progress: { verifiedSeq: number; lastSeq: number }) => {
            if (!signal.aborted)
              ep.push(
                notify('_agnes/v1/session.loading', {
                  sessionId: p.sessionId,
                  phase: 'verifying',
                  ...progress,
                }),
              )
          }
          entry = await waitForHistoryOpen(
            cx.registry,
            p.sessionId,
            signal,
            onProgress,
            (onHistoryProgress, historySignal) =>
              cx.registry.open({
                key: p.sessionId,
                cwd: binding.canonicalRoot,
                binding,
                resume: true,
                historySignal,
                onHistoryProgress,
              } as Parameters<typeof cx.registry.open>[0]),
          )
        } catch (error) {
          throwSessionOpenRpcError(error, p.sessionId)
        }
        if (!entry) throw rpcError('SESSION_NOT_FOUND', { sessionId: p.sessionId })
        try {
          if (wasOpen)
            await entry.session.verifyHistory({
              signal,
              onProgress: (progress) => {
                if (!signal.aborted)
                  ep.push(
                    notify('_agnes/v1/session.loading', {
                      sessionId: p.sessionId,
                      phase: 'verifying',
                      ...progress,
                    }),
                  )
              },
            })
        } catch (error) {
          throwSessionOpenRpcError(error, p.sessionId)
        }
        signal.throwIfAborted()
        if (recoverScheduledOwner) {
          // Opening and verifying above retain the same Host/bundle/history admission as every load.
          // Failed or cancelled opens leave the reservation pending and never enqueue a prompt.
          const grant = await cx.workspaces.managedChatAuthority?.authorizeExisting(p.sessionId)
          if (
            grant?.source !== 'schedule' ||
            !cx.sessionOwnership?.ownsNewReservation(p.sessionId, call.conn.principalId) ||
            !cx.sessionOwnership.activateNew(p.sessionId, call.conn.principalId)
          )
            throw rpcError('CAPABILITY_DENIED', {
              method,
              sessionId: p.sessionId,
              reason: 'session owner unavailable',
            })
          requireOwner(method, p.sessionId)
        }
        const feed = feedFor(entry, replay)
        if (!replay) return {}
        // Paged and bounded: core refuses an unbounded scan (E_SCAN_UNBOUNDED), and a single page would
        // silently truncate a long transcript at whatever limit was written here.
        const lastSeq = entry.session.lastSeq
        let replayMeta: MetaState | undefined
        for (let from = 1; from <= lastSeq; from += 500) {
          if (signal.aborted) throw new Error('session load disconnected')
          replayMeta = feed.replayLoad(
            (await entry.session.scan({
              fromSeq: from,
              toSeq: Math.min(lastSeq, from + 499),
              limit: 500,
            })) as EventEnvelope[],
            replayMeta,
          )
          ep.push(
            notify('_agnes/v1/session.loading', {
              sessionId: p.sessionId,
              phase: 'replaying',
              verifiedSeq: Math.min(lastSeq, from + 499),
              lastSeq,
            }),
          )
        }
        // Whatever is streaming now is not in the transcript yet; the snapshot says it.
        feed.previewResync()
        if (
          meta?.['ai.agnes.harness']?.exportWorkspacePaths === true &&
          call.conn.authKind === 'local' &&
          call.conn.credentialKind === 'local'
        ) {
          requireOwner(method, p.sessionId)
          return {
            _meta: {
              'ai.agnes.harness': {
                workspaceRoots: [
                  cx.workspaces.sessionPath(p.sessionId),
                  ...cx.workspaces.extraRoots(p.sessionId),
                ].filter(Boolean),
              },
            },
          }
        }
        return {}
      } finally {
        pending.delete(controller)
        if (!pending.size) loading.delete(p.sessionId)
      }
    }
  registerPermissionResume(ep, cx, requireOwner, feedFor, permissionPrompt)
  ep.register('session/load', loadSession(true))
  ep.register('_agnes/v1/session.open', loadSession(false))
}
