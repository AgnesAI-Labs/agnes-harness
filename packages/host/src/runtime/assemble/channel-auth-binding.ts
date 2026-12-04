import { randomBytes } from 'node:crypto'
import type {
  ChannelAuthControl,
  ChannelAuthManager,
  ChannelAuthProviderEntry,
} from '@agnes/host-extensions/profile/channel-auth'
import { CHANNEL_AUTH_MAX_CONCURRENT, CHANNEL_AUTH_TTL_MS } from '@agnes/host-extensions/profile/channel-auth'
import { type ChannelAuthStepResult, type ProfileServiceReceipt, rpcError } from '@agnes/protocol'

type BindingScope = { id: string; workspace: string }
type Approval = {
  request(
    input: {
      attemptId: string
      extension: string
      providerName: string
      sessionId: string
      workspace: string
    },
    signal: AbortSignal,
  ): Promise<ProfileServiceReceipt>
  poll(attemptId: string): Promise<ProfileServiceReceipt>
}
type BoundAuth = Extract<ChannelAuthStepResult, { state: 'completed' }>
type Attempt = {
  id: string
  session: BindingScope
  entry: ChannelAuthProviderEntry
  abort: AbortController
  innerId?: string
  busy: boolean
  committing?: boolean
  timedOut?: boolean
  result?: ChannelAuthStepResult
}

/** Pins native approval and the private login attempt to a single daemon-authorized session. */
export function createChannelAuthBinding(deps: {
  auth: ChannelAuthManager
  approvals: Approval
  provider(extension: string): ChannelAuthProviderEntry | undefined
  authorize(extension: string, session: BindingScope): Promise<void>
  finish(
    entry: ChannelAuthProviderEntry,
    session: BindingScope,
    step: BoundAuth,
    signal: AbortSignal,
    commit: () => void,
  ): Promise<{ instanceId: string } | { code: string }>
  signal: AbortSignal
}): ChannelAuthControl {
  const attempts = new Map<string, Attempt>()
  const stop = (attempt: Attempt) => {
    attempts.delete(attempt.id)
    attempt.abort.abort()
    if (attempt.innerId) void deps.auth.cancel({ attemptId: attempt.innerId }).catch(() => undefined)
  }
  deps.signal.addEventListener(
    'abort',
    () => {
      for (const attempt of attempts.values()) stop(attempt)
    },
    { once: true },
  )

  const requireAttempt = (id: string, sessionId: string, workspace: string | undefined) => {
    const attempt = attempts.get(id)
    if (
      !attempt ||
      attempt.session.id !== sessionId ||
      (workspace !== undefined && workspace !== attempt.session.workspace)
    )
      throw rpcError('SEMANTIC_REJECTED', { reason: 'CHANNEL_AUTH_NOT_FOUND' })
    return attempt
  }
  const failed = (attempt: Attempt, code: string): ChannelAuthStepResult => ({
    attemptId: attempt.id,
    state: 'failed',
    code,
  })
  const step = async (attempt: Attempt, code?: string): Promise<ChannelAuthStepResult> => {
    if (attempt.result) return attempt.result
    if (attempt.busy) throw rpcError('SEMANTIC_REJECTED', { reason: 'CHANNEL_AUTH_BUSY' })
    attempt.busy = true
    const signal = attempt.abort.signal
    try {
      attempt.entry.assertCurrent()
      if (!attempt.innerId) {
        if (code !== undefined) throw rpcError('INVALID_PARAMS')
        const receipt = await deps.approvals.poll(attempt.id)
        signal.throwIfAborted()
        if (receipt.state === 'approval-required')
          return { attemptId: attempt.id, state: 'approval-required', receipt }
        if (receipt.state !== 'completed') {
          attempt.result = failed(attempt, 'approval-refused')
          return attempt.result
        }
      }
      const next = attempt.innerId
        ? code === undefined
          ? await deps.auth.poll({ attemptId: attempt.innerId })
          : await deps.auth.submitCode({ attemptId: attempt.innerId, code })
        : await deps.auth.start({ extension: attempt.entry.extension, mode: 'qr' })
      attempt.innerId = next.attemptId
      if (next.state === 'completed') {
        const outcome = await deps.finish(attempt.entry, attempt.session, next, signal, () => {
          signal.throwIfAborted()
          attempt.committing = true
        })
        attempt.result =
          'instanceId' in outcome
            ? { attemptId: attempt.id, state: 'bound', instanceId: outcome.instanceId }
            : failed(attempt, outcome.code)
        return attempt.result
      }
      if (signal.aborted) {
        stop(attempt)
        return { attemptId: attempt.id, state: 'expired' }
      }
      const projected = { ...next, attemptId: attempt.id }
      if (next.state === 'expired' || next.state === 'failed') attempt.result = projected
      return projected
    } catch (error) {
      if (signal.aborted) return { attemptId: attempt.id, state: 'expired' }
      if (code !== undefined) throw error
      attempt.result = failed(attempt, 'binding-unavailable')
      return attempt.result
    } finally {
      attempt.busy = false
      if (attempt.timedOut) stop(attempt)
    }
  }

  return {
    async start(params, workspace) {
      if (!params.bind) return deps.auth.start(params)
      if (!workspace || params.mode !== 'qr' || params.config !== undefined) throw rpcError('INVALID_PARAMS')
      deps.signal.throwIfAborted()
      const entry = deps.provider(params.extension)
      if (!entry?.sessionBinding || !entry.manifest.auth?.sessionBinding) throw rpcError('CAPABILITY_DENIED')
      const session = { id: params.bind.sessionId, workspace }
      await deps.authorize(entry.extension, session)
      deps.signal.throwIfAborted()
      if (attempts.size >= CHANNEL_AUTH_MAX_CONCURRENT)
        throw rpcError('OVERLOADED', { reason: 'CHANNEL_AUTH_LIMIT' })
      const attempt: Attempt = {
        id: randomBytes(16).toString('hex'),
        session,
        entry,
        abort: new AbortController(),
        busy: false,
      }
      attempts.set(attempt.id, attempt)
      const timer = setTimeout(() => {
        if (attempt.committing && attempt.busy) attempt.timedOut = true
        else stop(attempt)
      }, CHANNEL_AUTH_TTL_MS)
      timer.unref?.()
      attempt.abort.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
      try {
        const receipt = await deps.approvals.request(
          {
            attemptId: attempt.id,
            extension: entry.extension,
            providerName: entry.manifest.displayName ?? entry.manifest.id,
            sessionId: session.id,
            workspace,
          },
          attempt.abort.signal,
        )
        attempt.abort.signal.throwIfAborted()
        return { attemptId: attempt.id, state: 'approval-required', receipt }
      } catch (error) {
        stop(attempt)
        throw error
      }
    },
    async poll(params, workspace) {
      if (!params.bind) return deps.auth.poll(params)
      if (!workspace) throw rpcError('CAPABILITY_DENIED')
      return step(requireAttempt(params.attemptId, params.bind.sessionId, workspace))
    },
    async submitCode(params, workspace) {
      if (!params.bind) return deps.auth.submitCode(params)
      if (!workspace) throw rpcError('CAPABILITY_DENIED')
      return step(requireAttempt(params.attemptId, params.bind.sessionId, workspace), params.code)
    },
    async cancel(params) {
      if (!params.bind) return deps.auth.cancel(params)
      const attempt = requireAttempt(params.attemptId, params.bind.sessionId, undefined)
      if (attempt.committing || attempt.result?.state === 'bound') return { cancelled: false }
      stop(attempt)
      return { cancelled: true }
    },
  }
}
