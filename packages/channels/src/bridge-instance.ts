import { realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type {
  ChannelConfiguration,
  ChannelInstance,
  ChannelProvider,
  ProfileManagedInit,
} from '@agnes/extension-api'
import { type ConnectOptions, sessionKeyFor, whitelistCredential } from './adapter.js'
import type { ReadChannelArtifact } from './artifact-delivery.js'
import {
  finishChannelCredentialRotation,
  instanceStorageKey,
  pendingChannelCredentialRotation,
  stableBindingKey,
} from './binding-migration.js'
import { ChannelBindings, chatTargetId } from './bindings.js'
import { type ChannelSubscriptionsPort, createSubscriptionRouter, fromBot } from './builtin-subscriptions.js'
import { createInstanceCheckpointPort } from './checkpoint.js'
import { decideAttention } from './runner/attention.js'
import type { RunnerConfig } from './runner/config.js'
import { readGroupArtifactDelivery } from './runner/group-artifact-delivery.js'
import { createGroupQuestionHandler } from './runner/group-question.js'
import { createRunner, type Runner, type RunnerDeps, type RunnerLog } from './runner/runner.js'
import { createRunnerSupervisor } from './runner/supervisor.js'
import { authExpiredError } from './runner/transport-state.js'
import { type ChannelTargetsPort, createTargetRouter, credentialFingerprint } from './targets.js'

const LIST_CHATS_TIMEOUT_MS = 5_000
const LIST_CHATS_MAX_PAGES = 2
const LIST_CHATS_MAX_ITEMS = 100
const READ_IO_METHODS = new Set<PropertyKey>([
  'listHistory',
  'fetchMessages',
  'listThread',
  'listMembers',
  'listChats',
  'verifyGroupQuestion',
  'readGroupQuestionContext',
])
const PLATFORM_IO_METHODS = new Set<PropertyKey>(['send', 'update', 'react', ...READ_IO_METHODS])

export interface ChannelBridgeOptions {
  owner: string
  stateDirectory: string
  resolveSecret(ref: string): Promise<string> | string
  createClient(config: RunnerConfig, stateDirectory: string): RunnerDeps['client']
  log: Record<'info' | 'warn' | 'error', (message: string) => void>
  /** Host pairings of this row's direct chats to plugin services; absent, no chat is routed to a service. */
  interactions?: RunnerDeps['interactions']
  targets?: ChannelTargetsPort
  /** Host claims of this row's group chats by a bundled app; absent, no chat is claimed. */
  subscriptions?: ChannelSubscriptionsPort
  /** Authorized session-scoped artifact reader for outbound attachments. */
  readArtifact?: ReadChannelArtifact
  /** Optional host-owned constructor for strictly pre-send unavailable errors on session attachments. */
  preSendUnavailable?: (message: string) => Error
  /** Test seam for the retries of a delivery to a paired service. */
  targetBackoff?: { baseMs: number; maxMs: number }
}

export type RunningInstanceRow = {
  id: string
  key: string
  instance: ChannelInstance
  workspace?: string
  allowedWorkspaces?: string[]
  policyDirty?: boolean
  cfg?: RunnerConfig
  bindings: ChannelBindings
  rowAbort: AbortController
  rowStopping: boolean
  rowEnded: boolean
  supervisor?: ReturnType<typeof createRunnerSupervisor>
  active?: Runner
  router?: ReturnType<typeof createTargetRouter>
  detach?: (() => void) | undefined
  subscriptions?: ReturnType<typeof createSubscriptionRouter>
  unlink?: (() => void) | undefined
  /** The current adapter behind the generation guard; replaced on each supervised restart. */
  adapter?: Awaited<ReturnType<ChannelProvider['create']>>
  failed?: { code: string }
  stopping?: Promise<void>
}

function effectiveAllowedWorkspaces(
  row: Pick<RunningInstanceRow, 'instance' | 'workspace' | 'allowedWorkspaces'>,
): readonly string[] | undefined {
  if (row.allowedWorkspaces !== undefined) {
    return row.allowedWorkspaces.length > 0 ? row.allowedWorkspaces : undefined
  }
  // Legacy v1 instances specified a single fixed `workspace` without v2 fields (`mode`, `allowedWorkspaces`, `unboundPolicy`).
  if (
    row.workspace !== undefined &&
    row.instance.mode === undefined &&
    row.instance.unboundPolicy === undefined
  ) {
    return [row.workspace]
  }
  return undefined
}

export function workspaceAllowed(
  row: Pick<RunningInstanceRow, 'instance' | 'workspace' | 'allowedWorkspaces'>,
  sessionWorkspace: string | undefined,
): boolean {
  if (row.instance.mode === 'dedicated') return false
  const allowed = effectiveAllowedWorkspaces(row)
  if (!allowed) return true
  return sessionWorkspace !== undefined && allowed.includes(sessionWorkspace)
}

export function channelBindingReady(
  bindings: ChannelBindings,
  sessionId: string,
  targetId: string,
  workspace: string,
  duringRestore = false,
): boolean {
  const runner = bindings.runner
  const binding = bindings.activeForSession(sessionId).find((item) => item.targetId === targetId)
  if (!runner || !binding?.accountId || binding.mode !== 'sync' || binding.workspace !== workspace)
    return false
  const status = runner.status()
  return (
    (status.channel === 'connected' || (duringRestore && status.channel === 'connecting')) &&
    status.daemon === 'connected' &&
    runner.cache.current(binding.routeKey)?.id === sessionId &&
    runner.bindingReady(binding.routeKey, sessionId)
  )
}

export function validateChannelConfiguration(
  provider: ChannelProvider,
  config: ChannelConfiguration,
  stateDirectory: string,
): void {
  if (
    !config ||
    !Array.isArray(config.instances) ||
    config.instances.length > 32 ||
    !isAbsolute(stateDirectory)
  )
    throw new Error('Invalid channel configuration')
  const ids = new Set<string>()
  const allowed = [...provider.manifest.credentials.required, ...provider.manifest.credentials.optional]
  for (const instance of config.instances) {
    if (
      !instance ||
      typeof instance !== 'object' ||
      typeof instance.id !== 'string' ||
      !/^[a-z][a-z0-9-]{0,47}$/.test(instance.id) ||
      ids.has(instance.id) ||
      (instance.label !== undefined && (typeof instance.label !== 'string' || instance.label.length > 128)) ||
      (instance.mode !== undefined && instance.mode !== 'shared' && instance.mode !== 'dedicated') ||
      (instance.unboundPolicy !== undefined &&
        instance.unboundPolicy !== 'guide' &&
        instance.unboundPolicy !== 'auto-create' &&
        instance.unboundPolicy !== 'silent') ||
      (instance.workspace !== undefined &&
        (typeof instance.workspace !== 'string' ||
          instance.workspace.length === 0 ||
          instance.workspace.length > 4096 ||
          !isAbsolute(instance.workspace))) ||
      (instance.agent !== undefined &&
        (typeof instance.agent !== 'string' ||
          instance.agent.length === 0 ||
          instance.agent.length > 512 ||
          !/^[a-zA-Z0-9@_./#-]+$/.test(instance.agent))) ||
      (instance.allowedWorkspaces !== undefined &&
        (!Array.isArray(instance.allowedWorkspaces) ||
          instance.allowedWorkspaces.length > 64 ||
          instance.allowedWorkspaces.some(
            (entry) =>
              typeof entry !== 'string' || entry.length === 0 || entry.length > 4096 || !isAbsolute(entry),
          ))) ||
      !Array.isArray(instance.allowFrom) ||
      instance.allowFrom.length > 1024 ||
      instance.allowFrom.some(
        (entry) => typeof entry !== 'string' || entry.length === 0 || entry.length > 256,
      ) ||
      typeof instance.requireMention !== 'boolean'
    )
      throw new Error('Invalid or duplicate channel instance')
    if (
      instance.unboundPolicy === 'auto-create' &&
      (instance.allowFrom.length === 0 || !instance.workspace || !instance.agent)
    )
      throw new Error('Auto-create unbound policy requires allowFrom, workspace, and agent')
    ids.add(instance.id)
    if (
      !instance.credentialRefs ||
      typeof instance.credentialRefs !== 'object' ||
      Array.isArray(instance.credentialRefs) ||
      Object.entries(instance.credentialRefs).some(
        ([key, ref]) =>
          !allowed.includes(key) ||
          typeof ref !== 'string' ||
          !/^secret:\/\/[a-z0-9-]+\/[a-z0-9._-]+$/.test(ref),
      ) ||
      provider.manifest.credentials.required.some(
        (key) => !Object.hasOwn(instance.credentialRefs, key) || !instance.credentialRefs[key],
      )
    )
      throw new Error('Channel credentials require declared secret references')
  }
}

export function sameNonPolicyFields(a: ChannelInstance, b: ChannelInstance): boolean {
  return (
    (a.mode ?? 'shared') === (b.mode ?? 'shared') &&
    isDeepStrictEqual(a.credentialRefs, b.credentialRefs) &&
    isDeepStrictEqual(a.config ?? {}, b.config ?? {})
  )
}

export async function discoverRowChats(
  row: RunningInstanceRow,
  channelId: string,
  assertCurrent: () => void,
) {
  if (
    row.failed ||
    row.rowStopping ||
    row.rowEnded ||
    !row.adapter ||
    !row.cfg ||
    row.active?.status().channel === 'auth-expired' ||
    row.active?.status().channel === 'stopped' ||
    row.subscriptions?.claimedInstance()
  )
    return
  const adapter = row.adapter
  const runner = row.active
  const cfg = row.cfg
  if (adapter.capabilities().read?.chats !== true || typeof adapter.listChats !== 'function') return
  const listChats = adapter.listChats.bind(adapter)
  let timer: ReturnType<typeof setTimeout> | undefined
  let complete = false
  let malformed = false
  try {
    const chats = await Promise.race([
      (async () => {
        const collected: Array<{ id: string; name?: string; chatType?: 'dm' | 'group'; routeId?: string }> =
          []
        let cursor: string | undefined
        for (let page = 0; page < LIST_CHATS_MAX_PAGES && collected.length < LIST_CHATS_MAX_ITEMS; page++) {
          const channelState = row.active?.status().channel
          if (
            row.rowStopping ||
            row.rowEnded ||
            channelState === 'auth-expired' ||
            channelState === 'stopped'
          )
            return collected
          const result = await listChats(cursor ? { cursor } : {})
          if (!result || !Array.isArray(result.chats)) break
          for (const chat of result.chats) {
            if (collected.length >= LIST_CHATS_MAX_ITEMS) break
            if (!chat || typeof chat.id !== 'string' || !chat.id) {
              malformed = true
              continue
            }
            const chatType = chat.chatType === 'dm' || chat.chatType === 'group' ? chat.chatType : undefined
            if (
              chat.routeId !== undefined &&
              (typeof chat.routeId !== 'string' || !chat.routeId || chat.routeId.length > 512)
            ) {
              malformed = true
              continue
            }
            collected.push({
              id: chat.id,
              ...(typeof chat.name === 'string' ? { name: chat.name } : {}),
              ...(chatType ? { chatType } : {}),
              ...(chat.routeId ? { routeId: chat.routeId } : {}),
            })
          }
          if (result.cursor === undefined || result.cursor === '') {
            complete = true
            break
          }
          if (typeof result.cursor !== 'string' || result.cursor === cursor) break
          cursor = result.cursor
        }
        return collected
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('listChats timed out')), LIST_CHATS_TIMEOUT_MS)
        timer.unref?.()
      }),
    ])
    assertCurrent()
    if (
      row.rowStopping ||
      row.rowEnded ||
      row.active?.status().channel === 'auth-expired' ||
      row.active?.status().channel === 'stopped' ||
      row.adapter !== adapter ||
      row.active !== runner ||
      chats.length === 0
    )
      return
    const rawAccountId = (adapter as { accountId?: unknown }).accountId
    const adapterAccountId = typeof rawAccountId === 'string' && rawAccountId ? rawAccountId : undefined
    const liveAccountId = row.active?.status().account?.accountId ?? adapterAccountId
    const knownAccountId = liveAccountId ?? row.bindings.knownAccountId()
    const accountId = knownAccountId ?? row.key
    const routeFor = (chat: { id: string; type: 'dm' | 'group' }) =>
      sessionKeyFor({ tenant: cfg.tenant, agent: cfg.agent, channel: channelId, chat })
    row.bindings.mergeDiscoveredChats(accountId, chats, routeFor, {
      provisional: knownAccountId === undefined,
    })
    const [chat] = chats
    if (
      complete &&
      !malformed &&
      liveAccountId &&
      chats.length === 1 &&
      chat?.chatType === 'dm' &&
      (cfg.allowFrom.length === 0 || cfg.allowFrom.includes(chat.id))
    ) {
      return {
        accountId: liveAccountId,
        chatId: chat.id,
        targetId: chatTargetId(liveAccountId, routeFor({ id: chat.routeId ?? chat.id, type: 'dm' })),
      }
    }
  } catch {
    // Transient platform read failures or timeouts must never break runtime.session().
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function stopInstanceRow(row: RunningInstanceRow): Promise<void> {
  if (!row.stopping) {
    row.rowStopping = true
    row.rowAbort.abort('instance-stopped')
    row.stopping = (async () => {
      row.supervisor?.stopIntake()
      let failed = false
      try {
        await Promise.allSettled([row.router?.drain(), row.bindings.serial(() => Promise.resolve())])
        await row.active?.stop({ drainMs: 2000 })
      } catch {
        failed = true
      }
      try {
        await row.supervisor?.stop({ drainMs: 0 })
      } catch {
        failed = true
      } finally {
        row.detach?.()
        row.unlink?.()
        row.rowEnded = true
      }
      if (failed) throw new Error('channel shutdown could not be confirmed')
    })()
  }
  return row.stopping
}

export async function startInstanceRow(input: {
  provider: ChannelProvider
  instance: ChannelInstance
  init: ProfileManagedInit
  options: ChannelBridgeOptions
  assertCurrent: () => void
  isStopped: () => boolean
  inFlight: Set<RunningInstanceRow>
  ensurePrivateDirectory: (path: string) => void
  onUnconfirmedShutdown: (row: RunningInstanceRow) => void
  deferredMigration?: { legacyKey: string; migrate(workspace: string): void }
}): Promise<RunningInstanceRow> {
  const {
    provider,
    init,
    options,
    assertCurrent,
    isStopped,
    inFlight,
    ensurePrivateDirectory,
    onUnconfirmedShutdown,
  } = input
  const instance = structuredClone(input.instance)
  const key = instanceStorageKey(options.owner, instance.id)
  const stableKey = stableBindingKey(key)
  let rotation = pendingChannelCredentialRotation(init.store, key, instance)
  let rotationVerified = !rotation
  let bindingKey = input.deferredMigration?.legacyKey ?? stableKey
  const targets = options.targets
  const subscriptions = options.subscriptions
    ? createSubscriptionRouter(options.subscriptions, instance.id)
    : undefined
  const rowAbort = new AbortController()
  const rowSignal = AbortSignal.any([init.signal, rowAbort.signal])
  let row: RunningInstanceRow | undefined
  const assertRowCurrent = () => {
    assertCurrent()
    if (isStopped() || row?.rowStopping || row?.rowEnded || rowAbort.signal.aborted)
      throw new Error('Channel instance is stopping')
  }
  let stage = 'workspace'
  let workspace: string | undefined = instance.workspace
  let allowedWorkspaces: string[] | undefined = instance.allowedWorkspaces
  try {
    assertRowCurrent()
    if (instance.workspace !== undefined) {
      workspace = await realpath(instance.workspace)
      assertRowCurrent()
      input.deferredMigration?.migrate(workspace)
      bindingKey = stableKey
    }
    assertRowCurrent()
    if (instance.allowedWorkspaces !== undefined) {
      allowedWorkspaces = await Promise.all(instance.allowedWorkspaces.map((entry) => realpath(entry)))
    }
    assertRowCurrent()
    const bindings = new ChannelBindings(
      init.store,
      bindingKey,
      assertRowCurrent,
      (id) => targets?.paired(instance.id, id) ?? false,
      (chat) => subscriptions?.claimsChat(chat) ?? false,
      (bindingWorkspace) => rotationVerified && row !== undefined && workspaceAllowed(row, bindingWorkspace),
    )
    const state = join(options.stateDirectory, key)
    stage = 'state-directory'
    ensurePrivateDirectory(state)
    const launchAgent = instance.agent && instance.agent !== 'default' ? instance.agent : undefined
    const cfg: RunnerConfig = {
      channel: provider.id,
      tenant: key,
      agent: 'default',
      ...(launchAgent ? { launchAgent } : {}),
      workspace: workspace ?? '',
      unboundPolicy: instance.unboundPolicy ?? 'silent',
      connect: { kind: 'unix', path: 'host-discovery' },
      credentialsFile: '',
      allowFrom: [...instance.allowFrom],
      requireMention: instance.requireMention,
      ackReaction: 'off',
      outbound: { costLine: false },
      directory: { sync: false },
      healthz: { enabled: false, port: 0 },
    }
    row = {
      id: instance.id,
      key,
      instance,
      ...(workspace !== undefined ? { workspace } : {}),
      ...(allowedWorkspaces !== undefined ? { allowedWorkspaces } : {}),
      cfg,
      bindings,
      rowAbort,
      rowStopping: false,
      rowEnded: false,
      ...(subscriptions ? { subscriptions } : {}),
    }
    const activeRow = row
    let current: Awaited<ReturnType<ChannelProvider['create']>> | undefined
    if (targets)
      activeRow.router = createTargetRouter({
        targets,
        instanceId: instance.id,
        credentials: credentialFingerprint(instance.credentialRefs),
        cfg,
        adapter: () => current ?? refuse(),
        runner: () => activeRow.active,
        bindings,
        signal: rowSignal,
        claimed: () => activeRow.subscriptions?.claimedInstance() ?? false,
        ...(options.targetBackoff ? { backoff: options.targetBackoff } : {}),
      })
    activeRow.supervisor = createRunnerSupervisor(async () => {
      assertRowCurrent()
      stage = 'credentials'
      const secrets: Record<string, string> = {}
      for (const [secretKey, ref] of Object.entries(instance.credentialRefs)) {
        secrets[secretKey] = await options.resolveSecret(ref)
        assertRowCurrent()
      }
      // Do not forward platform diagnostic details, which can contain authentication headers.
      const log: RunnerLog = {
        info: () => options.log.info('channel runtime event'),
        warn: () => options.log.warn('channel runtime warning'),
        error: () => options.log.error('channel runtime error'),
      }
      stage = 'adapter'
      const adapter = await provider.create({ config: instance.config ?? {} })
      let client: RunnerDeps['client'] | undefined
      try {
        assertRowCurrent()
        if (adapter.manifest.id !== provider.id || !isDeepStrictEqual(adapter.manifest, provider.manifest))
          throw new Error('Channel adapter differs from its registered manifest')
        if (
          Object.entries(adapter.capabilities()).some(
            ([cap, value]) =>
              value === true &&
              provider.manifest.capabilities[cap as keyof typeof provider.manifest.capabilities] !== true,
          )
        )
          throw new Error('Channel adapter exceeds its declared capabilities')
        stage = 'backend'
        client = options.createClient(cfg, state)
        let generationAuthExpired = false
        let generationAuthReason: string | undefined
        let generationRunner: Runner | undefined
        let generationAttached = false
        let publishTarget: (() => void) | undefined
        const guarded = new Proxy(adapter, {
          get(target, prop) {
            const value = Reflect.get(target, prop)
            if (typeof value !== 'function') return value
            return (...args: unknown[]) => {
              if (prop !== 'disconnect') {
                const isAsyncIo = PLATFORM_IO_METHODS.has(prop) || prop === 'connect'
                const fail = (error: Error) => {
                  if (isAsyncIo) return Promise.reject(error)
                  throw error
                }
                try {
                  assertCurrent()
                } catch (error) {
                  return fail(error instanceof Error ? error : new Error(String(error)))
                }
                const status = generationRunner?.status()
                if (isAsyncIo && (generationAuthExpired || status?.channel === 'auth-expired')) {
                  return Promise.reject(authExpiredError(generationAuthReason ?? status?.reasonCode))
                }
                if (activeRow.rowEnded || (generationAttached && activeRow.adapter !== guarded)) {
                  return fail(new Error('Channel instance is stopped'))
                }
                if (READ_IO_METHODS.has(prop) && (activeRow.rowStopping || status?.channel === 'stopped')) {
                  return Promise.reject(new Error('Channel instance is stopped'))
                }
              }
              if (prop === 'connect' && activeRow.router) {
                const connect = args[0] as ConnectOptions
                args[0] = {
                  ...connect,
                  onStateChange(update) {
                    connect.onStateChange?.(update)
                    if (!connect.signal.aborted && update?.status === 'connected') publishTarget?.()
                  },
                } satisfies ConnectOptions
              }
              return Reflect.apply(value, target, args)
            }
          },
        })
        const checkpoint = createInstanceCheckpointPort(init.store, key, assertRowCurrent)
        const groupAnswer = options.interactions?.groupQuestion
        const verifyGroup = guarded.verifyGroupQuestion
        const readArtifact = options.readArtifact
        const groupQuestion =
          provider.id === 'feishu' && provider.manifest.auth?.sessionBinding && groupAnswer && verifyGroup
            ? createGroupQuestionHandler({
                direct(accountId) {
                  if (!rotationVerified || activeRow.active?.status().channel !== 'connected') return
                  const routes = bindings.summary().bindings.flatMap(({ sessionId }) =>
                    bindings
                      .activeForSession(sessionId)
                      .filter(
                        (route) =>
                          route.chatType === 'dm' && route.accountId === accountId && route.mode === 'sync',
                      )
                      .map(({ targetId, routeKey, deliveryEpoch }) => ({
                        sessionId,
                        targetId,
                        routeKey,
                        ...(deliveryEpoch ? { deliveryEpoch } : {}),
                      })),
                  )
                  return routes.length === 1 ? routes[0] : undefined
                },
                verify: verifyGroup,
                ...(guarded.readGroupQuestionContext ? { context: guarded.readGroupQuestionContext } : {}),
                ...(readArtifact
                  ? {
                      async deliver(binding, event, names, signal) {
                        if (event.sender.userId !== secrets.ownerOpenId)
                          return [{ kind: 'text', markdown: '仅绑定人可以用 /deliver 分享私聊会话的产物。' }]
                        const session = runner.cache.current(binding.routeKey)
                        if (session?.id !== binding.sessionId)
                          return [{ kind: 'text', markdown: '暂时无法读取已绑定的私聊会话。' }]
                        const result = await readGroupArtifactDelivery(names, {
                          session,
                          readArtifact,
                          signal,
                        })
                        return result.state === 'ready'
                          ? result.files
                          : [{ kind: 'text', markdown: result.message }]
                      },
                    }
                  : {}),
                answer: groupAnswer,
                credential: (event) =>
                  whitelistCredential(guarded.credentialOf(event), provider.manifest.credentials.exposes)
                    .cred,
                runner: () => runner,
              })
            : undefined
        const runner: Runner = createRunner({
          adapter: guarded,
          client,
          cfg,
          secrets,
          log,
          checkpoint,
          strictShutdown: true,
          onAuthExpired(reasonCode) {
            generationAuthExpired = true
            generationAuthReason = reasonCode
            if (publishTarget && activeRow.active === generationRunner) {
              publishTarget = undefined
              activeRow.detach?.()
              activeRow.detach = undefined
            }
          },
          ...(options.interactions ? { interactions: options.interactions } : {}),
          ...(groupQuestion ? { groupQuestion } : {}),
          ...(options.readArtifact ? { readArtifact: options.readArtifact } : {}),
          bindings: {
            resolve: (route, accountId, allowProvisional, directChatId) =>
              bindings.resolve(route, accountId, allowProvisional, directChatId),
            routeReserved: (route) => bindings.routeReserved(route),
            async restore() {
              if (!rotation) return bindings.restore()
              const pending = rotation
              const match = await discoverRowChats(activeRow, provider.id, assertRowCurrent)
              if (
                !match ||
                match.accountId !== pending.accountId ||
                match.targetId !== pending.targetId ||
                !bindings.isDirectChat(pending.targetId, pending.accountId, match.chatId) ||
                !workspaceAllowed(activeRow, pending.workspace) ||
                !bindings.bound(pending.targetId)
              )
                throw new Error('Could not verify the original channel owner after credential rotation')
              rotationVerified = true
              try {
                await bindings.restore()
                assertRowCurrent()
                if (
                  !channelBindingReady(bindings, pending.sessionId, pending.targetId, pending.workspace, true)
                )
                  throw new Error('Channel route did not become ready after credential rotation')
                finishChannelCredentialRotation(init.store, key, pending)
                rotation = undefined
              } catch (error) {
                rotationVerified = false
                throw error
              }
            },
            observe(event) {
              if (
                !rotationVerified ||
                event.kind !== 'message' ||
                activeRow.subscriptions?.claims(event) ||
                fromBot(event)
              )
                return
              if (decideAttention(event, cfg, false) !== 'respond') return
              const intent = adapter.toSession(event, { tenant: cfg.tenant, agent: cfg.agent })
              if (intent) bindings.observe(event, intent.sessionKey)
            },
            autoBind: (event, route, sessionId, ws) => bindings.autoBind(event, route, sessionId, ws),
            workspaceAllowed: (ws) => workspaceAllowed(activeRow, ws),
            // A claimed instance or group goes to its claimant before any pairing or session route.
            intercept: (event) =>
              activeRow.subscriptions?.intercept(event) || (activeRow.router?.intercept(event) ?? false),
          },
          refsPath: join(state, 'refs.sqlite'),
        })
        assertRowCurrent()
        generationRunner = runner
        activeRow.active = runner
        current = adapter
        activeRow.detach?.()
        activeRow.detach = undefined
        activeRow.adapter = guarded
        generationAttached = true
        bindings.runner = runner
        return {
          client,
          runner,
          // Host resumes watches on attach, so publish once per started runner when both ends are ready.
          onStarted(isCurrent) {
            const router = activeRow.router
            if (!router) return
            publishTarget = () => {
              if (!isCurrent() || activeRow.active !== runner) return
              const status = runner.status()
              if (status.channel !== 'connected' || status.daemon !== 'connected') return
              try {
                assertRowCurrent()
              } catch {
                return
              }
              publishTarget = undefined
              activeRow.detach?.()
              activeRow.detach = router.attach(runner, provider.manifest)
            }
            publishTarget()
            if (publishTarget) {
              activeRow.detach = client?.on('connectionStateChanged', (state) => {
                if (state === 'connected') publishTarget?.()
              })
            }
          },
        }
      } catch (error) {
        await adapter.disconnect().catch(() => {})
        await client?.close().catch(() => {})
        throw error
      }
    }, options.log)
    activeRow.unlink = activeRow.subscriptions?.attach({
      adapter: () => (activeRow.rowStopping || activeRow.rowEnded ? undefined : activeRow.adapter),
      runner: () => (activeRow.rowStopping || activeRow.rowEnded ? undefined : activeRow.active),
      bound: (chatId) => bindings.boundChat(chatId),
      occupied: () =>
        (options.targets?.pairings(instance.id).length ?? 0) > 0 ||
        (options.targets?.pending?.(instance.id) ?? false) ||
        bindings.boundAny(),
    })
    inFlight.add(activeRow)
    await activeRow.supervisor.start()
    assertRowCurrent()
    return activeRow
  } catch (error) {
    let cleanupFailed = false
    if (row) {
      try {
        await stopInstanceRow(row)
      } catch {
        cleanupFailed = true
      }
      delete row.bindings.runner
    }
    if (cleanupFailed) {
      if (row) onUnconfirmedShutdown(row)
      throw new Error('channel shutdown could not be confirmed')
    }
    if (isStopped() || init.signal.aborted) throw error
    assertCurrent()
    const code = (error as { code?: string } | null)?.code
    const failedStage = code === 'E_CONNECT_FAILED' ? 'platform' : stage
    const failedAbort = new AbortController()
    const failedRow: RunningInstanceRow = {
      id: instance.id,
      key,
      instance,
      ...(workspace !== undefined ? { workspace } : {}),
      ...(allowedWorkspaces !== undefined ? { allowedWorkspaces } : {}),
      rowAbort: failedAbort,
      rowStopping: false,
      rowEnded: false,
      bindings: new ChannelBindings(
        init.store,
        bindingKey,
        () => {
          assertCurrent()
          if (isStopped() || failedRow.rowStopping || failedRow.rowEnded || failedAbort.signal.aborted)
            throw new Error('Channel instance is stopping')
        },
        (id) => targets?.paired(instance.id, id) ?? false,
        (chat) => subscriptions?.claimsChat(chat) ?? false,
        (bindingWorkspace) => workspaceAllowed(failedRow, bindingWorkspace),
      ),
      failed: { code: `channel-${failedStage}` },
    }
    return failedRow
  } finally {
    if (row) inFlight.delete(row)
  }
}

function refuse(): never {
  throw new Error('Channel adapter is not running')
}
