import { realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type {
  ChannelConfiguration,
  ChannelInstance,
  ChannelProvider,
  ProfileManagedInit,
} from '@agnes/extension-api'
import { instanceStorageKey, stableBindingKey } from './binding-migration.js'
import { ChannelBindings } from './bindings.js'
import { type ChannelSubscriptionsPort, createSubscriptionRouter, fromBot } from './builtin-subscriptions.js'
import { decideAttention } from './runner/attention.js'
import type { RunnerConfig } from './runner/config.js'
import { createRunner, type Runner, type RunnerDeps, type RunnerLog } from './runner/runner.js'
import { createRunnerSupervisor } from './runner/supervisor.js'
import { type ChannelTargetsPort, createTargetRouter, credentialFingerprint } from './targets.js'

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
  /** Test seam for the retries of a delivery to a paired service. */
  targetBackoff?: { baseMs: number; maxMs: number }
}

export type RunningInstanceRow = {
  id: string
  key: string
  instance: ChannelInstance
  workspace: string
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
      typeof instance.workspace !== 'string' ||
      !isAbsolute(instance.workspace) ||
      typeof instance.agent !== 'string' ||
      !Array.isArray(instance.allowFrom) ||
      typeof instance.requireMention !== 'boolean'
    )
      throw new Error('Invalid or duplicate channel instance')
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
      provider.manifest.credentials.required.some((key) => !instance.credentialRefs[key])
    )
      throw new Error('Channel credentials require declared secret references')
  }
}

export function sameNonPolicyFields(a: ChannelInstance, b: ChannelInstance): boolean {
  return (
    a.workspace === b.workspace &&
    a.agent === b.agent &&
    isDeepStrictEqual(a.credentialRefs, b.credentialRefs) &&
    isDeepStrictEqual(a.config ?? {}, b.config ?? {})
  )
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
  const bindings = new ChannelBindings(
    init.store,
    stableBindingKey(key),
    assertRowCurrent,
    (id) => targets?.paired(instance.id, id) ?? false,
    (chat) => subscriptions?.claimsChat(chat) ?? false,
  )
  let stage = 'workspace'
  let workspace = instance.workspace
  try {
    assertRowCurrent()
    workspace = await realpath(instance.workspace)
    assertRowCurrent()
    const state = join(options.stateDirectory, key)
    stage = 'state-directory'
    ensurePrivateDirectory(state)
    const cfg: RunnerConfig = {
      channel: provider.id,
      tenant: key,
      agent: instance.agent,
      ...(instance.agent === 'default' ? {} : { launchAgent: instance.agent }),
      workspace,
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
      workspace,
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
        const guarded = new Proxy(adapter, {
          get(target, prop) {
            const value = Reflect.get(target, prop)
            if (typeof value !== 'function') return value
            return (...args: unknown[]) => {
              if (prop !== 'disconnect') {
                assertCurrent()
                if (activeRow.rowEnded) throw new Error('Channel instance is stopped')
              }
              return Reflect.apply(value, target, args)
            }
          },
        })
        const runner = createRunner({
          adapter: guarded,
          client,
          cfg,
          secrets,
          log,
          strictShutdown: true,
          ...(options.interactions ? { interactions: options.interactions } : {}),
          bindings: {
            resolve: (route) => bindings.resolve(route),
            restore: () => bindings.restore(),
            observe(event) {
              if (event.kind !== 'message' || activeRow.subscriptions?.claims(event) || fromBot(event)) return
              if (decideAttention(event, cfg, false) !== 'respond') return
              const intent = adapter.toSession(event, { tenant: cfg.tenant, agent: cfg.agent })
              if (intent) bindings.observe(event, intent.sessionKey)
            },
            // A claimed instance or group goes to its claimant before any pairing or session route.
            intercept: (event) =>
              activeRow.subscriptions?.intercept(event) || (activeRow.router?.intercept(event) ?? false),
          },
          refsPath: join(state, 'refs.sqlite'),
        })
        assertRowCurrent()
        activeRow.active = runner
        current = adapter
        activeRow.detach?.()
        activeRow.detach = activeRow.router?.attach(runner, provider.manifest)
        activeRow.adapter = guarded
        bindings.runner = runner
        return { client, runner }
      } catch (error) {
        await adapter.disconnect().catch(() => {})
        await client?.close().catch(() => {})
        throw error
      }
    }, options.log)
    activeRow.unlink = activeRow.subscriptions?.attach({
      adapter: () => activeRow.adapter,
      runner: () => activeRow.active,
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
    }
    delete bindings.runner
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
      workspace,
      rowAbort: failedAbort,
      rowStopping: false,
      rowEnded: false,
      bindings: new ChannelBindings(
        init.store,
        stableBindingKey(key),
        () => {
          assertCurrent()
          if (isStopped() || failedRow.rowStopping || failedRow.rowEnded || failedAbort.signal.aborted)
            throw new Error('Channel instance is stopping')
        },
        (id) => targets?.paired(instance.id, id) ?? false,
        (chat) => subscriptions?.claimsChat(chat) ?? false,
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
