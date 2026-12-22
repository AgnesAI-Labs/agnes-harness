import { randomBytes } from 'node:crypto'
import type { ChannelAuthFirstMessage } from '@agnes/extension-api'
import type {
  ChannelAuthControl,
  ChannelAuthManager,
  ChannelAuthProviderEntry,
  NewChannelAuthBinding,
  NewChannelAuthResult,
  PreparedChannelAuthStep,
} from '@agnes/host-extensions/profile/channel-auth'
import {
  CHANNEL_AUTH_MAX_CONCURRENT,
  CHANNEL_AUTH_TTL_MS,
  createChannelAuthDeadline,
} from '@agnes/host-extensions/profile/channel-auth'
import { type ChannelAuthStepResult, type ProfileServiceReceipt, rpcError } from '@agnes/protocol'

type BindingScope = { id: string; workspace: string; instanceId?: string }
type Approval = {
  request(
    input: {
      attemptId: string
      extension: string
      providerName: string
      sessionId: string
      workspace: string
      newSession?: true
      instanceId?: string
    },
    signal: AbortSignal,
  ): Promise<ProfileServiceReceipt>
  poll(attemptId: string): Promise<ProfileServiceReceipt>
}
type BoundAuth = Extract<ChannelAuthStepResult, { state: 'completed' }> & {
  firstMessage?: ChannelAuthFirstMessage
}
type FailedAuth = Extract<ChannelAuthStepResult, { state: 'failed' }>
type PreparedTarget = Pick<PreparedChannelAuthStep, 'instanceId' | 'targetId'>
type Attempt = {
  id: string
  session: BindingScope
  entry: ChannelAuthProviderEntry
  abort: AbortController
  deadline: ReturnType<typeof createChannelAuthDeadline>
  innerId?: string
  firstMessage?: ChannelAuthFirstMessage
  busy: boolean
  committing?: boolean
  timedOut?: boolean
  initial?: Promise<ChannelAuthStepResult>
  prepared?: {
    receipt: PreparedChannelAuthStep
    proceed(): void
    completion: Promise<NewChannelAuthResult>
  }
  result?: ChannelAuthStepResult | NewChannelAuthResult
}

type ChannelAuthBindingDeps = {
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
    prepare?: (target: PreparedTarget) => Promise<void>,
  ): Promise<{ instanceId: string } | { code: string }>
  checkNew?(binding: NewChannelAuthBinding): Promise<boolean>
  signal: AbortSignal
}

function failedAuth(attempt: Attempt, code: string): FailedAuth {
  return {
    attemptId: attempt.id,
    state: 'failed',
    code,
  }
}

function finishWithCredentialStage({
  auth,
  finish,
}: ChannelAuthBindingDeps): ChannelAuthBindingDeps['finish'] {
  return async (...params) => {
    let committed = false
    try {
      const result = await finish(...params)
      committed = 'instanceId' in result
      return result
    } finally {
      auth.finishCredentialStage(params[2].attemptId, committed)
    }
  }
}

function prepareNewBinding(
  attempt: Attempt,
  next: BoundAuth,
  finish: ChannelAuthBindingDeps['finish'],
  stop: (attempt: Attempt) => void,
) {
  const signal = attempt.abort.signal
  let reportReady!: (receipt: PreparedChannelAuthStep) => void
  const ready = new Promise<PreparedChannelAuthStep>((resolve) => {
    reportReady = resolve
  })
  const completion: Promise<NewChannelAuthResult> = Promise.resolve()
    .then(() =>
      finish(
        attempt.entry,
        attempt.session,
        next,
        signal,
        () => signal.throwIfAborted(),
        (target) => {
          signal.throwIfAborted()
          const receipt: PreparedChannelAuthStep = { attemptId: attempt.id, state: 'prepared', ...target }
          return new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(signal.reason)
            signal.addEventListener('abort', onAbort, { once: true })
            const proceed = () => {
              signal.removeEventListener('abort', onAbort)
              resolve()
            }
            attempt.prepared = { receipt, proceed, completion }
            reportReady(receipt)
          })
        },
      ),
    )
    .then(
      (outcome): NewChannelAuthResult => {
        if ('code' in outcome) return failedAuth(attempt, outcome.code)
        if (!attempt.committing || attempt.prepared?.receipt.instanceId !== outcome.instanceId)
          return failedAuth(attempt, 'binding-unavailable')
        return {
          attemptId: attempt.id,
          state: 'bound',
          instanceId: outcome.instanceId,
          sessionId: attempt.session.id,
        }
      },
      () => failedAuth(attempt, 'binding-unavailable'),
    )
    .then((result) => {
      attempt.result = result
      return result
    })
    .finally(() => {
      if (attempt.committing) attempt.busy = false
      if (attempt.timedOut) stop(attempt)
    })
  return Promise.race([ready, completion])
}

function startScopedAuth(auth: ChannelAuthManager, attempt: Attempt) {
  return auth.start({ extension: attempt.entry.extension, mode: 'qr' }, true, {
    ...(attempt.initial
      ? {
          firstMessage(message) {
            attempt.firstMessage = message
          },
        }
      : {}),
    privateMessageWait(deadline) {
      attempt.abort.signal.throwIfAborted()
      attempt.deadline.assertActive()
      attempt.deadline.schedule(deadline)
    },
  })
}

/** Pins native approval and the private login attempt to a single daemon-authorized session. */
export function createChannelAuthBinding(deps: ChannelAuthBindingDeps): ChannelAuthControl {
  const attempts = new Map<string, Attempt>()
  const finish = finishWithCredentialStage(deps)
  const stop = (attempt: Attempt) => {
    if (attempts.get(attempt.id) === attempt) attempts.delete(attempt.id)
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

  const requireAttempt = (
    id: string,
    sessionId: string,
    workspace: string | undefined,
    instanceId?: string,
  ) => {
    const attempt = attempts.get(id)
    if (
      !attempt ||
      attempt.session.id !== sessionId ||
      attempt.session.instanceId !== instanceId ||
      (workspace !== undefined && workspace !== attempt.session.workspace)
    )
      throw rpcError('SEMANTIC_REJECTED', { reason: 'CHANNEL_AUTH_NOT_FOUND' })
    return attempt
  }
  const step = async (
    attempt: Attempt,
    code?: string,
  ): Promise<ChannelAuthStepResult | PreparedChannelAuthStep> => {
    if (attempt.result) return attempt.result
    if (attempt.prepared) return attempt.prepared.receipt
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
          attempt.result = failedAuth(attempt, 'approval-refused')
          return attempt.result
        }
      }
      const next = attempt.innerId
        ? code === undefined
          ? await deps.auth.poll({ attemptId: attempt.innerId })
          : await deps.auth.submitCode({ attemptId: attempt.innerId, code })
        : await startScopedAuth(deps.auth, attempt)
      attempt.innerId = next.attemptId
      if (next.state === 'completed') {
        if (attempt.initial) {
          const firstMessage = attempt.firstMessage
          delete attempt.firstMessage
          return await prepareNewBinding(
            attempt,
            { ...next, ...(firstMessage ? { firstMessage } : {}) },
            finish,
            stop,
          )
        }
        const outcome = await finish(attempt.entry, attempt.session, next, signal, () => {
          signal.throwIfAborted()
          attempt.committing = true
        })
        attempt.result =
          'instanceId' in outcome
            ? { attemptId: attempt.id, state: 'bound', instanceId: outcome.instanceId }
            : failedAuth(attempt, outcome.code)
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
      attempt.result = failedAuth(attempt, 'binding-unavailable')
      return attempt.result
    } finally {
      if (!attempt.committing || !attempt.initial) attempt.busy = false
      if (attempt.timedOut) stop(attempt)
    }
  }

  return {
    async start(params, workspace, newSessionAttemptId) {
      if (
        newSessionAttemptId !== undefined &&
        (!params.bind || params.bind.instanceId !== undefined || !/^[a-f0-9]{32}$/.test(newSessionAttemptId))
      )
        throw rpcError('INVALID_PARAMS')
      if (!params.bind) return deps.auth.start(params)
      if (!workspace || params.mode !== 'qr' || params.config !== undefined) throw rpcError('INVALID_PARAMS')
      const { sessionId, instanceId } = params.bind
      if (instanceId !== undefined && !/^[a-z][a-z0-9-]{0,47}$/.test(instanceId))
        throw rpcError('INVALID_PARAMS')
      deps.signal.throwIfAborted()
      const entry = deps.provider(params.extension)
      if (!entry?.sessionBinding || !entry.manifest.auth?.sessionBinding) throw rpcError('CAPABILITY_DENIED')
      const session: BindingScope = { id: sessionId, workspace, ...(instanceId ? { instanceId } : {}) }
      await deps.authorize(entry.extension, session)
      deps.signal.throwIfAborted()
      const existing = newSessionAttemptId === undefined ? undefined : attempts.get(newSessionAttemptId)
      if (existing) {
        requireAttempt(existing.id, session.id, workspace)
        if (!existing.initial || existing.entry.extension !== entry.extension)
          throw rpcError('SEMANTIC_REJECTED', { reason: 'CHANNEL_AUTH_NOT_FOUND' })
        return existing.initial
      }
      if (attempts.size >= CHANNEL_AUTH_MAX_CONCURRENT)
        throw rpcError('OVERLOADED', { reason: 'CHANNEL_AUTH_LIMIT' })
      const deadline = createChannelAuthDeadline(CHANNEL_AUTH_TTL_MS, () => {
        if (attempt.committing && attempt.busy) attempt.timedOut = true
        else stop(attempt)
      })
      const attempt: Attempt = {
        id: newSessionAttemptId ?? randomBytes(16).toString('hex'),
        session,
        entry,
        abort: new AbortController(),
        deadline,
        busy: false,
      }
      attempts.set(attempt.id, attempt)
      attempt.abort.signal.addEventListener('abort', () => deadline.close(), { once: true })
      const initial = (async (): Promise<ChannelAuthStepResult> => {
        try {
          const receipt = await deps.approvals.request(
            {
              attemptId: attempt.id,
              extension: entry.extension,
              providerName: entry.manifest.displayName ?? entry.manifest.id,
              sessionId: session.id,
              workspace,
              ...(newSessionAttemptId === undefined ? {} : { newSession: true }),
              ...(instanceId ? { instanceId } : {}),
            },
            attempt.abort.signal,
          )
          attempt.abort.signal.throwIfAborted()
          return { attemptId: attempt.id, state: 'approval-required', receipt }
        } catch (error) {
          stop(attempt)
          throw error
        }
      })()
      if (newSessionAttemptId !== undefined) attempt.initial = initial
      return initial
    },
    async poll(params, workspace) {
      if (!params.bind) return deps.auth.poll(params)
      if (!workspace) throw rpcError('CAPABILITY_DENIED')
      return step(requireAttempt(params.attemptId, params.bind.sessionId, workspace, params.bind.instanceId))
    },
    async submitCode(params, workspace) {
      if (!params.bind) return deps.auth.submitCode(params)
      if (!workspace) throw rpcError('CAPABILITY_DENIED')
      return step(
        requireAttempt(params.attemptId, params.bind.sessionId, workspace, params.bind.instanceId),
        params.code,
      )
    },
    async cancel(params) {
      if (!params.bind) return deps.auth.cancel(params)
      const attempt = requireAttempt(
        params.attemptId,
        params.bind.sessionId,
        undefined,
        params.bind.instanceId,
      )
      if (attempt.committing || attempt.result?.state === 'bound') return { cancelled: false }
      stop(attempt)
      await attempt.prepared?.completion
      return { cancelled: true }
    },
    async commitNew({ attemptId, sessionId, workspace }) {
      const attempt = requireAttempt(attemptId, sessionId, workspace)
      if (!attempt.prepared) throw rpcError('SEMANTIC_REJECTED', { reason: 'CHANNEL_AUTH_NOT_PREPARED' })
      if (!attempt.committing && !attempt.result) {
        attempt.abort.signal.throwIfAborted()
        attempt.committing = true
        attempt.busy = true
        attempt.prepared.proceed()
      }
      return attempt.prepared.completion
    },
    async checkNew(binding) {
      await deps.authorize(binding.extension, { id: binding.sessionId, workspace: binding.workspace })
      return (await deps.checkNew?.(binding)) === true
    },
  }
}
