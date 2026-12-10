import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { AGNES_ERRORS } from '@agnes/protocol'
import { type Client, JsonRpcError } from '@agnes/sdk'
import type {
  Block,
  ChannelAdapter,
  ChannelCheckpointPort,
  ChannelEvent,
  ChannelMessage,
  ChatTarget,
  MessageEvent,
  MessageRef,
} from '../adapter.js'
import type { ReadChannelArtifact } from '../artifact-delivery.js'
import { fromBot } from '../builtin-subscriptions.js'
import { ChannelError } from '../errors.js'
import { Approval } from './approval.js'
import type { RunnerConfig } from './config.js'
import { type HealthzHandle, startHealthz } from './health.js'
import { Inbound } from './inbound.js'
import { handleInteraction, type InteractionAdmission } from './interactions.js'
import { noticeText } from './notices.js'
import { Outbound } from './outbound.js'
import { RefStore } from './ref-store.js'
import {
  bindingAllowsEvent,
  bindingAllowsInbound,
  bindingAllowsSession,
  cancelled,
  createChannelClaim,
  createInboundScheduler,
  createSentEchoTracker,
  createSlotActionValidator,
  isDaemonNotice,
  notifyEventSubscribers,
  remaining,
  resolveActiveSessionId,
  resolveInteractionRoutes,
  routeKeyForEvent,
  safeLog,
  sessionIdOf,
  settlePromises,
  slotSessionKeyFor,
  trimTrackedEntries,
  uniqueNoticeTargetKeys,
} from './runner-utils.js'
import { type BoundSession, SessionCache } from './session-cache.js'
import {
  connectAdapterWithRetry,
  createTransportController,
  type RunnerAccountMeta,
  type RunnerChannelState,
} from './transport-state.js'
import { createUnboundHandler, type RunnerBindingHooks } from './unbound.js'

export type RunnerLog = {
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
}

type RunnerClient = {
  initialize: Client['initialize']
  apis: Client['apis']
  on: Client['on']
  session: ConstructorParameters<typeof SessionCache>[0]['session']
  claim: Pick<Client['claim'], 'once'>
  approval: Pick<Client['approval'], 'decide'>
  call?: Client['call']
  close: Client['close']
}

export type RunnerDeps = {
  adapter: ChannelAdapter
  cfg: RunnerConfig
  secrets: Record<string, string>
  client: RunnerClient
  log: RunnerLog
  backoff?: { baseMs: number; maxMs: number; jitter?: () => number }
  refsPath?: string
  refMaxAgeMs?: number
  refGcIntervalMs?: number
  maxTrackedSessions?: number
  inboundSettleMs?: number
  /** Managed resources must not confirm shutdown when external cleanup is uncertain. */
  strictShutdown?: boolean
  bindings?: RunnerBindingHooks
  interactions?: InteractionAdmission
  groupQuestion?: (event: MessageEvent, signal: AbortSignal) => Promise<void>
  checkpoint?: ChannelCheckpointPort
  readArtifact?: ReadChannelArtifact
  onAuthExpired?: (reasonCode?: string) => void
  now?: () => number
}

export type RunnerStatus = {
  channel: RunnerChannelState
  daemon: 'connecting' | 'connected' | 'reconnecting' | 'closed'
  reasonCode?: string
  account?: RunnerAccountMeta
  lastEventAt?: string
  sessions: number
  degraded: string[]
}

export type Runner = {
  start(): Promise<void>
  stopIntake(): void
  stop(options?: { drainMs?: number }): Promise<void>
  status(): RunnerStatus
  readonly cache: SessionCache
  readonly inbound: Inbound
  directorySupported: boolean
  onEvent(handler: (event: ChannelEvent) => void): void
  unlink(key: string): Promise<void>
  baseline(sessionId: string): Promise<number>
  activate(key: string, target: ChatTarget | (() => ChatTarget)): Promise<void>
  bindingReady(key: string, sessionId: string): boolean
  updateTarget(key: string, target: ChatTarget): void
  watchManaged(
    key: string,
    sessionId: string,
    target: ChatTarget,
    assertCurrent: () => Promise<void>,
  ): Promise<() => void>
  handleInteraction(
    event: ChannelEvent,
    keys: readonly string[],
    options?: { routeAllowed?: (sessionId: string) => boolean; alreadyClaimed?: true },
  ): Promise<boolean>
  updateDirect(ref: MessageRef, block: Block): Promise<void>
  sendDirect(chat: ChatTarget, block: Block, deliveryKey: string): Promise<MessageRef>
  /** A whole message to a chat outside any session, chunked and throttled as a session reply. */
  sendMessage(
    chat: ChatTarget,
    message: ChannelMessage,
    deliveryKey?: string,
    beforeSend?: () => ChatTarget,
  ): Promise<MessageRef>
  /** At most once per event across processes, as for session-bound events; false when already claimed. */
  claim(event: ChannelEvent): Promise<boolean>
}

export function createRunner(dependencies: RunnerDeps): Runner {
  const abort = new AbortController()
  const resolveBinding = dependencies.bindings
    ? (key: string) => dependencies.bindings!.resolve(key)
    : undefined
  const sessionConfig = {
    cwd: dependencies.cfg.workspace,
    preset: 'channel',
    ...(dependencies.cfg.launchAgent ? { agent: dependencies.cfg.launchAgent } : {}),
  }
  const maxTrackedSessions = Math.max(1, dependencies.maxTrackedSessions ?? 1_024)
  let removeSession: ((key: string) => void) | undefined
  const cache = new SessionCache(dependencies.client, sessionConfig, {
    maxPendingKeys: maxTrackedSessions,
    onRemove: (key) => removeSession?.(key),
    ...(resolveBinding ? { resolve: (key: string) => resolveActiveSessionId(resolveBinding, key) } : {}),
  })
  if (dependencies.refsPath !== undefined && dependencies.refsPath !== ':memory:') {
    mkdirSync(dirname(dependencies.refsPath), { recursive: true })
  }
  const managed = new Map<string, BoundSession>()
  const managedActivations = new Map<string, Promise<BoundSession>>()
  const refs = new RefStore(
    dependencies.refsPath ?? ':memory:',
    dependencies.now === undefined ? {} : { clock: dependencies.now },
  )
  const now = dependencies.now ?? Date.now
  const refMaxAgeMs = dependencies.refMaxAgeMs ?? 30 * 24 * 60 * 60 * 1_000
  refs.gc(now() - refMaxAgeMs)
  let phase: 'new' | 'starting' | 'running' | 'stopping' | 'stopped' = 'new'
  let intake = true
  const approvalWatches = new Map<string, { session: object; dispose(): void }>()
  const transport = createTransportController({
    onAuthExpired(reasonCode) {
      intake = false
      for (const watch of approvalWatches.values()) watch.dispose()
      approvalWatches.clear()
      outbound.halt()
      dependencies.onAuthExpired?.(reasonCode)
      if (phase === 'running') void dependencies.adapter.disconnect().catch(() => undefined)
    },
  })
  const isLive = () => !abort.signal.aborted && !transport.isAuthExpired()
  const sentEchoes = createSentEchoTracker()
  const outbound = new Outbound({
    adapter: dependencies.adapter,
    nativeInteractions: !!dependencies.interactions,
    refs,
    cache,
    cfg: dependencies.cfg,
    caps: dependencies.adapter.capabilities(),
    limits: dependencies.adapter.manifest.limits,
    log: dependencies.log,
    assertSendable: () => transport.assertSendable(),
    onSent: (ref) => sentEchoes.remember(ref),
    ...(dependencies.readArtifact ? { readArtifact: dependencies.readArtifact } : {}),
    onHistoryRefused: async (key, error) => {
      const target = targets.get(key)
      return target !== undefined && inbound.refuseHistory(key, target, error)
    },
  })
  const targets = new Map<string, ChatTarget>()
  const requesters = new Map<string, string>()
  const approval = new Approval({
    adapter: dependencies.adapter,
    client: dependencies.client,
    cfg: dependencies.cfg,
    log: dependencies.log,
    signal: abort.signal,
    assertSendable: () => transport.assertSendable(),
    onSent: (ref) => sentEchoes.remember(ref),
    ...(dependencies.now === undefined ? {} : { clock: dependencies.now }),
    validateSlotAction: createSlotActionValidator({
      refs,
      managed,
      currentSession: (key) => cache.current(key),
      resolve: resolveBinding,
      isAvailable: isLive,
    }),
  })
  const degraded = new Map<string, Set<string>>()
  removeSession = (key) => {
    approvalWatches.get(key)?.dispose()
    approvalWatches.delete(key)
    requesters.delete(key)
    targets.delete(key)
    degraded.delete(key)
    outbound.detach(key)
  }
  outbound.onDegraded = (sessionKey, capability) => {
    const capabilities = degraded.get(sessionKey) ?? new Set<string>()
    capabilities.add(capability)
    degraded.delete(sessionKey)
    degraded.set(sessionKey, capabilities)
    trimTracked()
    safeWarn('channel outbound capability degraded', { sessionKey, capability })
  }
  let participantSupported = false
  const attachOutbound = (key: string, session: BoundSession, target: ChatTarget): void => {
    if (transport.isAuthExpired()) return
    if (!dependencies.bindings) {
      outbound.attach(key, session, target)
      return
    }
    const resolved = dependencies.bindings.resolve(key)
    if (!resolved || resolved.sessionId !== session.id) return
    const mode = resolved.mode ?? 'sync'
    if (mode === 'context-only') return
    outbound.attach(key, session, target, resolved.afterSeq, mode === 'notify-approve', undefined, {
      deliveryEpoch: resolved.deliveryEpoch ?? null,
      verbosity: resolved.verbosity ?? 'verbose',
      finalSummary: mode === 'notify-approve',
    })
  }
  const inbound = new Inbound({
    adapter: dependencies.adapter,
    claim: dependencies.client.claim,
    joinParticipant: async (sessionId, credential) => {
      if (!participantSupported || dependencies.client.call === undefined) return
      await dependencies.client.call('_agnes/v1/participant.join', {
        sessionId,
        credential,
      })
    },
    cache,
    config: dependencies.cfg,
    signal: abort.signal,
    assertSendable: () => transport.assertSendable(),
    sendRetry: outbound.sendMessage.bind(outbound),
    onSent: (ref) => sentEchoes.remember(ref),
    maxPendingLanes: maxTrackedSessions,
    log: dependencies.log,
    ...(resolveBinding
      ? {
          queueWhileBusy: dependencies.adapter.manifest.auth?.sessionBinding === true,
          canRoute: (key: string, session?: BoundSession) =>
            bindingAllowsInbound(resolveBinding, key, session),
        }
      : {}),
    handleText: (key, session, event, isRouteLive) =>
      approval.handleText(key, session, event, () => isLive() && isRouteLive()),
    ...(!resolveBinding
      ? {
          onNewSession: async (key: string) => {
            if (abort.signal.aborted || transport.isAuthExpired()) return
            const session = await cache.renew(key)
            if (abort.signal.aborted || transport.isAuthExpired() || !cache.owns(key, session)) {
              await cache.evict(key, session)
              return
            }
            const target = targets.get(key)
            outbound.detach(key, { retire: true })
            degraded.delete(key)
            if (target !== undefined) {
              outbound.attach(key, session, target)
              watchApproval(key, session, target)
            }
          },
        }
      : {}),
    onHistoryRefused: (key) => {
      // evict removes targets, output pumps and approval watches synchronously, before detach I/O.
      void cache.evict(key).catch(() => safeWarn('channel refused session detach failed'))
    },
    onSession: (key, session, target, requesterUserId) => {
      if (abort.signal.aborted || transport.isAuthExpired() || !cache.owns(key, session)) return
      if (!bindingAllowsInbound(resolveBinding, key, session)) return
      requesters.set(key, requesterUserId)
      targets.delete(key)
      targets.set(key, target)
      attachOutbound(key, session, target)
      if (!dependencies.bindings) watchApproval(key, session, target)
      trimTracked()
    },
  })
  const unbound = dependencies.bindings
    ? createUnboundHandler({
        adapter: dependencies.adapter,
        cfg: dependencies.cfg,
        client: dependencies.client,
        outbound,
        inbound,
        bindings: dependencies.bindings,
        signal: abort.signal,
        now,
        getPreset: () => sessionConfig.preset,
        safeWarn,
      })
    : undefined
  const subscribers: Array<(event: ChannelEvent) => void> = []
  let daemonState: RunnerStatus['daemon'] = 'closed'
  let lastEventAt: string | undefined
  let startPromise: Promise<void> | undefined
  let shutdownPromise: Promise<void> | undefined
  let healthz: HealthzHandle | undefined
  const unsubscribers: Array<() => void> = []
  const pendingInbound = createInboundScheduler(maxTrackedSessions)
  const gcTimer = setInterval(
    () => {
      try {
        refs.gc(now() - refMaxAgeMs)
      } catch (error) {
        safeError('channel outbound ref gc failed', { error: String(error) })
      }
    },
    dependencies.refGcIntervalMs ?? Math.min(refMaxAgeMs, 60 * 60 * 1_000),
  )
  gcTimer.unref()

  const runner: Runner = {
    cache,
    inbound,
    directorySupported: false,
    async unlink(key) {
      await inbound.pause(key)
      await outbound.detachAndWait(key)
      await cache.evict(key)
    },
    async baseline(sessionId) {
      const session = await dependencies.client.session.attach(sessionId, { filter: { acpUpdates: false } })
      try {
        const timeline = await session.projectUI(undefined, { surface: 'channel' })
        // The caller commits the returned floor before allowing inbound routing.
        return timeline.upto
      } finally {
        await session.detach()
      }
    },
    async activate(key, target) {
      transport.assertSendable()
      if ((dependencies.bindings?.resolve(key)?.mode ?? 'sync') === 'context-only') {
        outbound.detach(key)
        return
      }
      const { session } = await cache.get(key)
      if (transport.isAuthExpired()) {
        await cache.evict(key, session).catch(() => undefined)
        transport.assertSendable()
      }
      if (abort.signal.aborted || !cache.owns(key, session)) return
      if (!bindingAllowsSession(resolveBinding, key, session.id)) {
        await cache.evict(key, session).catch(() => undefined)
        return
      }
      const priorTarget = targets.get(key)
      try {
        const liveTarget = typeof target === 'function' ? target() : target
        targets.set(key, liveTarget)
        attachOutbound(key, session, liveTarget)
        await outbound.flush(key)
        transport.assertSendable()
      } catch (error) {
        if (cache.owns(key, session)) {
          outbound.detach(key)
          if (priorTarget !== undefined) targets.set(key, priorTarget)
          else targets.delete(key)
          await cache.evict(key, session).catch(() => undefined)
        }
        throw error
      }
      if (abort.signal.aborted || !cache.owns(key, session)) return
      if (!dependencies.bindings) {
        inbound.resume(key)
        return
      }
      const current = dependencies.bindings.resolve(key)
      if (!current || (current.mode ?? 'sync') === 'context-only' || current.sessionId !== session.id) {
        await cache.evict(key, session).catch(() => undefined)
        return
      }
      if ((current.mode ?? 'sync') === 'sync') inbound.resume(key)
    },
    bindingReady: (key, sessionId) =>
      intake && isLive() && inbound.ready(key) && outbound.attached(key, sessionId),
    updateTarget(key, target) {
      if (targets.has(key)) targets.set(key, target)
      outbound.updateTarget(key, target)
    },

    async watchManaged(key, sessionId, target, assertCurrent) {
      transport.assertSendable()
      const pending = managedActivations.get(key)
      if (pending) {
        await pending
        transport.assertSendable()
        return () => {}
      }
      if (managed.has(key)) return () => {}
      const activation = Promise.resolve().then(async () => {
        let session: BoundSession
        try {
          session = await dependencies.client.session.attach(sessionId, { filter: { acpUpdates: false } })
        } catch (error) {
          if (!(error instanceof JsonRpcError) || error.code !== AGNES_ERRORS.SESSION_NOT_FOUND) throw error
          transport.assertSendable()
          // A task session may be closed after a daemon restart while its native question stays open
          // in the ledger. The attach feed only serves loaded sessions, so open it once before retrying.
          await dependencies.client.session.load(sessionId, { history: 'none' })
          transport.assertSendable()
          session = await dependencies.client.session.attach(sessionId, { filter: { acpUpdates: false } })
        }
        if (abort.signal.aborted || transport.isAuthExpired()) {
          await session.detach()
          transport.assertSendable()
          throw new Error('channel stopped')
        }
        managed.set(key, session)
        outbound.attach(key, session, target, undefined, true, assertCurrent)
        try {
          await outbound.flush(key)
          transport.assertSendable()
        } catch (error) {
          if (managed.get(key) === session) {
            managed.delete(key)
            outbound.detach(key)
            await session.detach().catch(() => {})
          }
          throw error
        }
        if (managed.get(key) !== session) throw new Error('channel stopped')
        return session
      })
      managedActivations.set(key, activation)
      let session: BoundSession
      try {
        session = await activation
      } finally {
        if (managedActivations.get(key) === activation) managedActivations.delete(key)
      }
      return () => {
        if (managed.get(key) !== session) return
        managed.delete(key)
        outbound.detach(key)
        void session.detach().catch(() => {})
      }
    },
    async handleInteraction(event, keys, { routeAllowed, alreadyClaimed } = {}) {
      if (!dependencies.interactions || event.kind !== 'cardAction' || !isLive()) return false
      await Promise.all(keys.map((key) => outbound.flush(key)))
      if (!isLive()) return false
      return handleInteraction({
        event,
        adapter: dependencies.adapter,
        refs,
        admission: dependencies.interactions,
        routes: () => resolveInteractionRoutes(keys, managed, cache, resolveBinding, isLive, routeAllowed),
        feedback: {
          claim: alreadyClaimed ? async () => true : runner.claim,
          sendMessage: runner.sendMessage,
        },
        allowFrom: dependencies.cfg.allowFrom,
        flush: (key) => outbound.flush(key),
      })
    },
    updateDirect: (ref, block) => outbound.updateDirect(ref, block),
    onEvent(handler) {
      subscribers.push(handler)
    },
    sendDirect: (chat, block, deliveryKey) => outbound.sendDirect(chat, block, deliveryKey),
    sendMessage: (chat, message, deliveryKey, beforeSend) =>
      outbound.sendMessage(chat, message, deliveryKey, beforeSend),
    claim: createChannelClaim(dependencies.client.claim, dependencies.adapter.manifest.id, safeWarn),

    start() {
      if (phase === 'running') return Promise.resolve()
      if (phase === 'starting' && startPromise !== undefined) return startPromise
      if (phase === 'stopping' || phase === 'stopped') {
        return Promise.reject(new ChannelError('E_CONNECT_FAILED', 'runner cannot restart after stop'))
      }
      phase = 'starting'
      startPromise = startRunner()
      return startPromise
    },

    stopIntake() {
      intake = false
    },

    stop(options) {
      return shutdown(options)
    },

    status() {
      return {
        ...transport.status(),
        daemon: daemonState,
        ...(lastEventAt === undefined ? {} : { lastEventAt }),
        sessions: cache.keys().length,
        degraded: [...degraded]
          .flatMap(([key, values]) => [...values].map((capability) => `${key}:${capability}`))
          .sort(),
      }
    },
  }

  const receive = (event: ChannelEvent): void => {
    if (!intake || transport.isAuthExpired() || abort.signal.aborted || sentEchoes.isEcho(event)) return
    const groupQuestion = event.kind === 'message' && event.groupQuestion === true
    if (!groupQuestion) dependencies.bindings?.observe(event)
    if (dependencies.bindings?.intercept?.(event)) {
      lastEventAt = new Date().toISOString()
      return
    }
    // A bot sender may reach a subscriber or paired service above, but never a session.
    if (fromBot(event)) return
    const routeKey = routeKeyForEvent(dependencies.adapter, dependencies.cfg, event)
    const directChatId = event.chat.type === 'dm' ? event.chat.id : undefined
    const resolveEventBinding = dependencies.bindings
      ? (key: string) => dependencies.bindings?.resolve(key, event.accountId, false, directChatId)
      : undefined
    const resolveCardBinding =
      resolveEventBinding && event.kind === 'cardAction' && dependencies.interactions
        ? (key: string) => dependencies.bindings?.resolve(key, event.accountId, true, directChatId)
        : undefined
    let unboundTask: (() => Promise<void>) | undefined
    let binding: ReturnType<NonNullable<typeof resolveEventBinding>>
    if (groupQuestion) {
      const answer = dependencies.groupQuestion
      if (!answer || event.chat.type !== 'group' || !event.mentions.bot) return
      unboundTask = () => answer(event, abort.signal)
    } else if (resolveEventBinding) {
      const resolved = (resolveCardBinding ?? resolveEventBinding)(routeKey)
      if (!resolved) {
        if (dependencies.adapter.renderPassiveReply) return
        if (dependencies.bindings?.routeReserved?.(routeKey)) return
        unboundTask = unbound?.prepare(event, routeKey)
        if (!unboundTask) return
      } else {
        const mode = resolved.mode ?? 'sync'
        if (mode === 'context-only') return
        if (mode === 'notify-approve' && event.kind !== 'cardAction') return
        binding = resolved
      }
    }
    lastEventAt = new Date().toISOString()
    const expectedSessionId = binding?.sessionId
    const eventAllowed = (sessionId = expectedSessionId) =>
      isLive() && bindingAllowsEvent(resolveEventBinding, routeKey, sessionId, event.kind)
    const retryAllowed = () =>
      eventAllowed() && resolveEventBinding?.(routeKey)?.deliveryEpoch === binding?.deliveryEpoch
    pendingInbound.schedule(
      event,
      async () => {
        if (!isLive()) return
        if (unboundTask) {
          await unboundTask()
          return
        }
        const nativeCardAllowed = (sessionId = expectedSessionId) =>
          isLive() &&
          (!resolveCardBinding || sessionId === expectedSessionId) &&
          bindingAllowsEvent(resolveCardBinding, routeKey, sessionId, event.kind) &&
          resolveCardBinding?.(routeKey)?.deliveryEpoch === binding?.deliveryEpoch
        if (
          event.kind === 'cardAction' &&
          nativeCardAllowed() &&
          (await runner.handleInteraction(event, [routeKey], { routeAllowed: nativeCardAllowed }))
        )
          return
        if (!eventAllowed()) return
        const canDecide = resolveBinding
          ? (sessionId: string) => sessionId === expectedSessionId && eventAllowed(sessionId)
          : undefined
        if (await approval.handleAction(event, canDecide)) return
        if (event.kind === 'cardAction') {
          if (!eventAllowed()) return
          const slotKey = slotSessionKeyFor(dependencies.adapter, dependencies.cfg, event)
          if (await approval.handleSlotAction(slotKey, event)) return
        }
        if (binding?.mode === 'notify-approve' || !isLive()) return
        if (
          resolveBinding &&
          (expectedSessionId === undefined ||
            !bindingAllowsInbound(resolveEventBinding, routeKey, { id: expectedSessionId }))
        )
          return
        await inbound.handle(event, retryAllowed)
      },
      {
        dropped: () => inbound.replyAtCapacity(event, retryAllowed),
        failed: () => safeError('channel inbound dispatch failed', { eventId: event.eventId }),
      },
    )
    notifyEventSubscribers(subscribers, event, safeWarn)
  }

  const startCancelled = (): boolean => abort.signal.aborted || transport.isStopped() || phase !== 'starting'

  async function startRunner(): Promise<void> {
    try {
      daemonState = 'connecting'
      if (dependencies.cfg.healthz.enabled) {
        const started = await startHealthz(runner, dependencies.cfg.healthz.port)
        if (startCancelled()) {
          await started.close().catch(() => undefined)
          throw cancelled()
        }
        healthz = started
      }
      try {
        await dependencies.client.initialize()
      } catch {
        throw new ChannelError('E_DAEMON_UNAVAILABLE', 'channel runner could not initialize daemon')
      }
      if (startCancelled()) throw cancelled()
      daemonState = 'connected'

      unsubscribers.push(
        dependencies.client.on('connectionStateChanged', (value) => {
          if (abort.signal.aborted || transport.isStopped()) return
          if (value === 'connected' || value === 'reconnecting' || value === 'closed') daemonState = value
        }),
      )

      let apis: Awaited<ReturnType<RunnerClient['apis']>>
      try {
        apis = await dependencies.client.apis()
      } catch {
        throw new ChannelError('E_DAEMON_UNAVAILABLE', 'channel runner could not inspect daemon APIs')
      }
      if (startCancelled()) throw cancelled()
      const methods = new Set(apis.families.flatMap((family) => family.methods))
      if (!methods.has('_agnes/v1/session.attach')) {
        throw new ChannelError('E_CAPABILITY_MISSING', 'daemon does not expose _agnes/v1/session.attach')
      }
      runner.directorySupported = methods.has('_agnes/v1/directory.upsert')
      participantSupported = methods.has('_agnes/v1/participant.join')
      if (!apis.profile.presets.allowed.includes('channel')) {
        sessionConfig.preset = apis.profile.presets.default
        safeWarn('channel preset is unavailable; using daemon profile default')
      }

      const recover =
        (reason: 'gap' | 'generationChanged') =>
        (payload: unknown): void => {
          const sessionId = sessionIdOf(payload)
          if (sessionId !== undefined) {
            void outbound.flushSession(sessionId, reason).catch(() => {
              safeError('channel outbound recovery flush failed', { sessionId, reason })
            })
          }
        }
      unsubscribers.push(dependencies.client.on('gap', recover('gap')))
      unsubscribers.push(dependencies.client.on('generationChanged', recover('generationChanged')))
      unsubscribers.push(
        dependencies.client.on('notice', (payload) => {
          if (abort.signal.aborted || transport.isAuthExpired() || !isDaemonNotice(payload)) return
          const text = noticeText(payload)
          if (text === null) return
          for (const key of uniqueNoticeTargetKeys(targets, payload.sessionId, (k) => cache.current(k)?.id)) {
            void outbound
              .sendNotice(
                key,
                { blocks: [{ kind: 'text', markdown: text }] },
                `${payload.kind}\0${payload.sessionId ?? ''}\0${payload.at}\0${text}`,
              )
              .catch(() => safeWarn('channel daemon notice delivery failed', { kind: payload.kind }))
          }
        }),
      )

      await connectAdapterWithRetry({
        adapter: dependencies.adapter,
        secrets: dependencies.secrets,
        log: dependencies.log,
        signal: abort.signal,
        ...(dependencies.backoff ? { backoff: dependencies.backoff } : {}),
        ...(dependencies.checkpoint ? { checkpoint: dependencies.checkpoint } : {}),
        ...(dependencies.groupQuestion ? { receiveGroupQuestions: true } : {}),
        maxAttempts: 3,
        transport,
        onEvent: receive,
        ...(dependencies.bindings?.restore ? { restore: dependencies.bindings.restore } : {}),
        safeWarn,
      })
      if (startCancelled()) throw cancelled()
      phase = 'running'
      if (transport.isAuthExpired()) void dependencies.adapter.disconnect().catch(() => undefined)
    } catch (error) {
      await shutdown()
      throw error
    }
  }

  function shutdown(options: { drainMs?: number } = {}): Promise<void> {
    shutdownPromise ??= (async () => {
      const drainMs = Math.max(0, options.drainMs ?? 5_000)
      const deadline = Date.now() + drainMs
      // Keep a small slice of the one end-to-end budget for disconnect/client.close even when
      // admitted work consumes the rest. The outer signal timer remains the final hard stop.
      const cleanupReserveMs = Math.min(250, Math.ceil(drainMs / 4))
      const workDeadline = deadline - cleanupReserveMs
      phase = 'stopping'
      intake = false
      clearInterval(gcTimer)
      transport.markStopped()
      if (healthz !== undefined) {
        const closed = await settlePromises(
          [healthz.close().catch(() => safeWarn('channel health server close failed'))],
          remaining(workDeadline),
        )
        if (!closed) safeWarn('channel health server close timed out')
      }
      healthz = undefined
      for (const unsubscribe of unsubscribers.splice(0)) {
        try {
          unsubscribe()
        } catch {
          safeWarn('channel daemon subscription cleanup failed')
        }
      }
      const inboundDrained = await pendingInbound.settle(
        inbound.pendingRetryNotices(),
        Math.min(dependencies.inboundSettleMs ?? 1_000, remaining(workDeadline)),
      )
      if (!inboundDrained) {
        safeWarn('channel inbound drain exceeded its grace window; cancelling admitted work', {
          pending: pendingInbound.size,
        })
      }
      if (!inboundDrained) abort.abort()
      const outboundDrained = await settlePromises(
        outbound.keys().map((key) => outbound.flush(key)),
        remaining(workDeadline),
      )
      if (!outboundDrained) {
        safeWarn('channel outbound drain exceeded its grace window; forcing disconnect', {
          pending: outbound.keys().length,
        })
      }
      abort.abort()
      const outboundStop = outbound.stop()
      const cacheStop = Promise.all([
        cache.stop(),
        ...[...managed.values()].map((session) => session.detach()),
      ])
      managed.clear()
      const resourcesStopped = await settlePromises([cacheStop, outboundStop], remaining(workDeadline))
      if (!resourcesStopped) safeWarn('channel runner resource drain timed out; forcing disconnect')
      let cleanupFailed = false
      const disconnect = dependencies.adapter.disconnect().catch(() => {
        cleanupFailed = true
      })
      const clientClose = dependencies.client.close().catch(() => {
        cleanupFailed = true
      })
      const transportsClosed = await settlePromises([disconnect, clientClose], remaining(deadline))
      if (!transportsClosed) safeWarn('channel transport close timed out')
      try {
        refs.close()
      } catch {
        safeWarn('channel outbound ref store close failed')
      }
      daemonState = 'closed'
      phase = 'stopped'
      if (
        dependencies.strictShutdown &&
        (cleanupFailed || !inboundDrained || !outboundDrained || !resourcesStopped || !transportsClosed)
      )
        throw new ChannelError('E_CONNECT_FAILED', 'channel shutdown could not be confirmed')
    })()
    return shutdownPromise
  }

  function safeWarn(message: string, meta?: Record<string, unknown>): void {
    safeLog(dependencies.log, 'warn', message, meta)
  }
  function safeError(message: string, meta?: Record<string, unknown>): void {
    safeLog(dependencies.log, 'error', message, meta)
  }

  function watchApproval(key: string, session: BoundSession, target: ChatTarget): void {
    if (dependencies.adapter.renderPassiveReply || abort.signal.aborted || transport.isAuthExpired()) return
    const current = approvalWatches.get(key)
    if (current?.session === session) return
    current?.dispose()
    approvalWatches.set(key, {
      session,
      dispose: approval.watch(key, session, target, () => requesters.get(key)),
    })
  }

  function trimTracked(): void {
    trimTrackedEntries(targets, degraded, maxTrackedSessions, (oldest) => {
      outbound.detach(oldest)
      const expected = cache.current(oldest)
      if (expected !== undefined) void cache.evict(oldest, expected).catch(() => undefined)
    })
  }

  return runner
}
