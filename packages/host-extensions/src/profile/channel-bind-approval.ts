import { decisionSubjectDigest } from '@agnes/core'
import type { DecisionSnapshot } from '@agnes/extension-api'
import { type Actor, type DecisionSpec, type ProfileServiceReceipt, rpcError } from '@agnes/protocol'
import { CHANNEL_AUTH_MAX_CONCURRENT, CHANNEL_AUTH_TTL_MS } from './channel-auth.js'
import { HOST_DECISION_ACTIVATION, type HostDecisionOwner } from './host-decisions.js'
import type { ProfileJournal, ProfileOperation } from './journal.js'

export const CHANNEL_BIND_OWNER = 'core/channel-bind'
const SERVICE = 'bind'
const keyFor = (attemptId: string) =>
  decisionSubjectDigest({ owner: CHANNEL_BIND_OWNER, operationId: attemptId })
const sourceFor = (operationId: string) => ({
  owner: CHANNEL_BIND_OWNER,
  operationId,
  sourcePackage: 'host',
  packageVersion: '1',
  alive() {},
})

type Request = {
  attemptId: string
  extension: string
  providerName: string
  sessionId: string
  workspace: string
  newSession?: true
  instanceId?: string
}
type Attempt = {
  requestDigest: string
  expiresAt: number
  signal: AbortSignal
  opening: Promise<ProfileServiceReceipt>
  decisionId?: string
  cancel(): void
}

const approved = (decision: DecisionSnapshot) =>
  !decision.invalidation &&
  !decision.consumption &&
  decision.result?.reason === 'answered' &&
  decision.result.response.option === 'allowed-once'

const refused = (operationId: string, code = 'APPROVAL_WITHDRAWN'): ProfileServiceReceipt => ({
  state: 'refused',
  operationId,
  code,
})

/** Authorize the shared connection and its session binding before starting provider authentication. */
export function createChannelBindApprovals(deps: {
  decisions(): Promise<{ journal: ProfileJournal; actor: Actor }>
  clock(): number
}): {
  owner: HostDecisionOwner
  request(input: Request, signal: AbortSignal): Promise<ProfileServiceReceipt>
  poll(attemptId: string): Promise<ProfileServiceReceipt>
} {
  const attempts = new Map<string, Attempt>()
  const active = (attempt: Attempt) => !attempt.signal.aborted && deps.clock() < attempt.expiresAt
  const live = (attemptId: string, attempt: Attempt) => attempts.get(attemptId) === attempt && active(attempt)

  async function refuseWaiting(key: string, code: string) {
    const { journal, actor } = await deps.decisions()
    await journal.locked(async () => {
      const current = journal.operations.get(key)
      const handle = current?.receipt.decision
      if (current?.receipt.state !== 'approval-required' || !handle) return
      await journal.write(
        { ...current, receipt: refused(current.receipt.operationId, code) },
        code === 'APPROVAL_WITHDRAWN' ? journal.decisions(actor).withdrawnEvents([handle], 'withdrawn') : [],
      )
    })
  }

  const owner: HostDecisionOwner = {
    alive(operation) {
      const attempt = attempts.get(operation.receipt.operationId)
      return (
        operation.owner === CHANNEL_BIND_OWNER &&
        operation.service === SERVICE &&
        !!attempt?.decisionId &&
        operation.receipt.decision?.id === attempt.decisionId &&
        active(attempt)
      )
    },
    async answered(operation, decision) {
      if (approved(decision) && owner.alive(operation)) return
      const code =
        decision.result?.reason === 'answered' && decision.result.response.option !== 'allowed-once'
          ? 'APPROVAL_REFUSED'
          : 'APPROVAL_WITHDRAWN'
      await refuseWaiting(operation.key, code)
    },
  }

  async function open(input: Request, attempt: Attempt) {
    const { attemptId } = input
    const { requestDigest, expiresAt } = attempt
    const { journal, actor } = await deps.decisions()
    const key = keyFor(attemptId)
    const existing = journal.operations.get(key)
    if (existing) {
      if (existing.requestDigest !== requestDigest)
        throw rpcError('SEMANTIC_REJECTED', { code: 'ID_CONFLICT' })
      return refused(attemptId)
    }
    const source = {
      ...sourceFor(attemptId),
      alive() {
        if (!live(attemptId, attempt)) throw rpcError('CAPABILITY_DENIED')
      },
    }
    const decision = await journal.decisions(actor, CHANNEL_AUTH_TTL_MS).port(source).request(specFor(input))
    const receipt: ProfileServiceReceipt = { state: 'approval-required', operationId: attemptId, decision }
    const operation: ProfileOperation = {
      key,
      control: null,
      requestDigest,
      digest: decisionSubjectDigest({ owner: CHANNEL_BIND_OWNER, input, expiresAt }),
      actorId: actor.id,
      owner: CHANNEL_BIND_OWNER,
      service: SERVICE,
      source: 'channel-page',
      activationId: HOST_DECISION_ACTIVATION,
      receipt,
      input,
      prepared: { expiresAt },
    }
    return journal.locked(async () => {
      if (journal.operations.has(key)) return refused(attemptId)
      // Make the operation answerable when its journal row first becomes visible.
      attempt.decisionId = decision.id
      await journal.write(operation)
      return receipt
    })
  }

  return {
    owner,
    async request(input, signal) {
      const { attemptId } = input
      const requestDigest = decisionSubjectDigest(input)
      const existing = attempts.get(attemptId)
      if (existing) {
        if (existing.requestDigest !== requestDigest)
          throw rpcError('SEMANTIC_REJECTED', { code: 'ID_CONFLICT' })
        return active(existing) ? existing.opening : refused(attemptId)
      }
      if (signal.aborted) return refused(attemptId)
      for (const attempt of attempts.values()) if (!active(attempt)) attempt.cancel()
      if (attempts.size >= CHANNEL_AUTH_MAX_CONCURRENT)
        throw rpcError('OVERLOADED', { reason: 'CHANNEL_AUTH_LIMIT' })
      const expiresAt = deps.clock() + CHANNEL_AUTH_TTL_MS
      const detach = () => {
        signal.removeEventListener('abort', cancel)
        if (attempts.get(attemptId) === attempt) attempts.delete(attemptId)
      }
      function cancel() {
        if (attempts.get(attemptId) !== attempt) return
        detach()
        void attempt.opening
          .then(() => {
            if (attempt.decisionId) return refuseWaiting(keyFor(attemptId), 'APPROVAL_WITHDRAWN')
          })
          .catch(() => undefined)
      }
      const request = structuredClone(input)
      const attempt: Attempt = {
        requestDigest,
        expiresAt,
        signal,
        cancel,
        opening: Promise.resolve()
          .then(() => open(request, attempt))
          .then(
            (receipt) => {
              if (!live(attemptId, attempt)) {
                cancel()
                return refused(attemptId)
              }
              if (receipt.state === 'refused') detach()
              return receipt
            },
            (error) => {
              detach()
              if (!active(attempt)) return refused(attemptId)
              throw error
            },
          ),
      }
      attempts.set(attemptId, attempt)
      signal.addEventListener('abort', cancel, { once: true })
      return attempt.opening
    },
    async poll(attemptId) {
      const attempt = attempts.get(attemptId)
      if (!attempt || !active(attempt)) return refused(attemptId)
      const receipt = await attempt.opening
      if (!receipt.decision) return receipt
      const handle = receipt.decision
      const { journal, actor } = await deps.decisions()
      const decisions = journal.decisions(actor)
      const source = sourceFor(attemptId)
      const decision = await decisions.port(source).get(handle)
      const key = keyFor(attemptId)
      if (!approved(decision) && (decision.result || decision.invalidation || decision.consumption)) {
        const operation = journal.operations.get(key)
        if (operation) await owner.answered(operation, decision)
      }
      return journal.locked(async () => {
        const current = journal.operations.get(key)
        if (!current || !live(attemptId, attempt)) return refused(attemptId)
        if (current.receipt.state !== 'approval-required' || !approved(decision))
          return structuredClone(current.receipt)
        const completed: ProfileServiceReceipt = { state: 'completed', operationId: attemptId }
        try {
          await journal.write(
            { ...current, receipt: completed },
            decisions.consumptionEvents([handle], source, attemptId),
            () => {
              if (!live(attemptId, attempt)) throw rpcError('CAPABILITY_DENIED')
            },
          )
        } catch (error) {
          if (!live(attemptId, attempt)) return refused(attemptId)
          throw error
        }
        return live(attemptId, attempt) ? completed : refused(attemptId)
      })
    },
  }
}

function specFor(input: Request): DecisionSpec {
  const fields = (
    labels: { channel: string; instance: string; session: string; workspace: string; access: string },
    access: string,
  ) => [
    { label: labels.channel, value: input.providerName },
    ...(input.instanceId ? [{ label: labels.instance, value: input.instanceId }] : []),
    ...(!input.newSession ? [{ label: labels.session, value: input.sessionId }] : []),
    { label: labels.workspace, value: input.workspace },
    { label: labels.access, value: access },
  ]
  return {
    key: input.attemptId,
    purpose: 'channel.bind',
    subject: input,
    prompt: input.newSession
      ? 'Allow connecting this bot and synchronizing its verified direct chat with a new session?'
      : input.instanceId
        ? 'Allow re-authorizing this bot and resuming its existing session?'
        : 'Allow creating or reusing a shared channel connection and synchronizing messages between this session and the channel?',
    options: ['allowed-once', 'rejected'],
    responseSchema: { type: 'null' },
    presentation: {
      en: {
        title: input.newSession
          ? 'Connect bot and create a dedicated session'
          : input.instanceId
            ? 'Re-authorize this bot'
            : 'Bind this session to a shared channel',
        fields: fields(
          {
            channel: 'Channel',
            instance: 'Bot connection',
            session: 'Session ID',
            workspace: 'Workspace',
            access: 'Access',
          },
          input.newSession
            ? 'Synchronize messages between the verified direct chat and the new session.'
            : input.instanceId
              ? 'Resume synchronization between this bot and its original session.'
              : 'Create or reuse a shared connection and synchronize this session’s messages with the channel.',
        ),
      },
      'zh-CN': {
        title: input.newSession
          ? '绑定机器人并新建专属会话'
          : input.instanceId
            ? '重新授权此机器人'
            : '将此会话绑定到共享渠道',
        fields: fields(
          {
            channel: '渠道',
            instance: '机器人连接',
            session: '会话 ID',
            workspace: '工作区',
            access: '授权范围',
          },
          input.newSession
            ? '在已验证私聊与新会话之间同步消息。'
            : input.instanceId
              ? '恢复这个机器人与原会话之间的消息同步。'
              : '创建或复用共享连接，并在此会话与渠道之间同步消息。',
        ),
      },
    },
  }
}
