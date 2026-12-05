import { lstatSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import type {
  ChannelConfiguration,
  ChannelInstance,
  ChannelProvider,
  ChannelRuntime,
  ChannelSessionAttachment,
  OwnedStore,
  ProfileManagedInit,
} from '@agnes/extension-api'
import { channelKind } from '@agnes/extension-api'
import { createPrivateDirectorySync, hasPrivateDaclSync } from '@agnes/system-node'
import type { ChannelAdapter, ChatTarget } from './adapter.js'
import {
  bindingScopeFingerprint,
  deleteInstanceBindings,
  instanceStorageKey,
  legacyBindingKey,
  legacyInstanceFingerprint,
  loadStableBindings,
  pruneOrphanedBindings,
  stableBindingKey,
} from './binding-migration.js'
import { ChannelBindings } from './bindings.js'
import {
  type ChannelBridgeOptions,
  channelBindingReady,
  discoverRowChats,
  type RunningInstanceRow,
  sameNonPolicyFields,
  startInstanceRow,
  stopInstanceRow,
  validateChannelConfiguration,
  workspaceAllowed,
} from './bridge-instance.js'
import { credentialFingerprint } from './targets.js'

export type { ReadChannelArtifact } from './artifact-delivery.js'
export { prepareChannelCredentialRotation } from './binding-migration.js'
export type { ChannelBridgeOptions }

export function canRefreshChannelCredentials(instance: ChannelInstance, store: OwnedStore, owner: string) {
  const key = stableBindingKey(instanceStorageKey(owner, instance.id))
  const stable = store.get(key)
  const legacy = store.scan({ prefix: `${key}:`, limit: 1 })
  return (
    legacy.rows.length === 0 &&
    (stable === undefined ||
      (stable !== null &&
        typeof stable === 'object' &&
        !Array.isArray(stable) &&
        Array.isArray(stable.bindings) &&
        stable.bindings.length === 0))
  )
}

/** Recovery projection for a stopped failed runtime. No credentials, fresh targets or transport. */
export function channelBindingSnapshot(
  provider: ChannelProvider,
  config: ChannelConfiguration,
  store: OwnedStore,
  owner: string,
) {
  return {
    provider: provider.id,
    instances: config.instances.map((instance) => {
      const key = instanceStorageKey(owner, instance.id)
      const resolved = loadStableBindings(
        store,
        key,
        bindingScopeFingerprint(instance),
        legacyInstanceFingerprint(instance),
        { readOnly: true },
      )
      if (resolved.invalidated)
        return { id: instance.id, connection: null, recovery: true, version: 0, bindings: [] }
      const bindings = new ChannelBindings(store, resolved.key, () => {})
      return { id: instance.id, connection: null, recovery: true, ...bindings.summary() }
    }),
  }
}

/** One current-profile resource. All platform-independent forwarding remains in the runner. */
export async function startChannelBridge(
  provider: ChannelProvider,
  init: ProfileManagedInit,
  options: ChannelBridgeOptions,
): Promise<ChannelRuntime> {
  const running: RunningInstanceRow[] = []
  const inFlight = new Set<RunningInstanceRow>()
  const unconfirmed = new Set<RunningInstanceRow>()
  let stopped = false
  let stopping: Promise<void> | undefined
  let reconcileQueue: Promise<void> = Promise.resolve()
  let reconfiguringCount = 0
  const assertCurrent = () => {
    init.signal.throwIfAborted()
    init.assertCurrent()
  }
  const aborted = () => {
    void stop().catch(() => {})
  }
  const stop = () => {
    if (!stopping) {
      stopping = (async () => {
        stopped = true
        const targetsToStop = new Set<RunningInstanceRow>([...running, ...inFlight, ...unconfirmed])
        for (const row of targetsToStop) row.supervisor?.stopIntake()
        // Abort an in-flight connect before the supervisor waits for its startup to settle.
        const firstStop = Promise.allSettled([...targetsToStop].map((row) => stopInstanceRow(row)))
        await reconcileQueue.catch(() => undefined)
        const firstResults = await firstStop
        const remaining = [...new Set<RunningInstanceRow>([...running, ...inFlight, ...unconfirmed])].filter(
          (row) => !targetsToStop.has(row),
        )
        const remainingResults =
          remaining.length > 0 ? await Promise.allSettled(remaining.map((row) => stopInstanceRow(row))) : []
        const rejected = [...firstResults, ...remainingResults].find(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        )
        if (rejected) throw rejected.reason
      })().finally(() => init.signal.removeEventListener('abort', aborted))
    }
    return stopping
  }
  init.onShutdown(async () => {
    await stop()
    return { state: 'settled' }
  })
  channelKind.validate(provider)
  const config = init.config as unknown as ChannelConfiguration
  validateChannelConfiguration(provider, config, options.stateDirectory)
  init.signal.addEventListener('abort', aborted, { once: true })

  const stopManagedRow = async (row: RunningInstanceRow) => {
    const index = running.indexOf(row)
    if (index >= 0) running.splice(index, 1)
    inFlight.add(row)
    try {
      await stopInstanceRow(row)
    } catch (error) {
      unconfirmed.add(row)
      throw error
    } finally {
      inFlight.delete(row)
    }
  }

  const applyReconfigure = async (nextConfig: ChannelConfiguration) => {
    assertCurrent()
    if (stopped) throw new Error('Channel resource is stopping')
    if (unconfirmed.size > 0) throw new Error('channel shutdown could not be confirmed')
    const nextById = new Map(nextConfig.instances.map((instance) => [instance.id, instance]))
    const currentById = new Map(running.map((row) => [row.id, row]))

    const removed = running.filter((row) => !nextById.has(row.id))
    for (const row of removed) {
      currentById.delete(row.id)
      await stopManagedRow(row)
      assertCurrent()
      if (stopped) throw new Error('Channel resource is stopping')
      deleteInstanceBindings(init.store, row.key, legacyInstanceFingerprint(row.instance))
    }

    const toRestart = new Set<string>()
    for (const instance of nextConfig.instances) {
      const existing = currentById.get(instance.id)
      const needsRestart =
        existing?.failed !== undefined || existing?.active?.status().channel === 'auth-expired'
      if (
        !existing ||
        (!needsRestart && !existing.policyDirty && isDeepStrictEqual(existing.instance, instance))
      )
        continue
      if (!needsRestart && sameNonPolicyFields(existing.instance, instance) && existing.cfg) {
        let nextWorkspace: string | undefined
        let nextAllowedWorkspaces: string[] | undefined
        let resolvedPaths = true
        try {
          if (instance.workspace !== undefined) nextWorkspace = await realpath(instance.workspace)
          if (instance.allowedWorkspaces !== undefined) {
            nextAllowedWorkspaces = await Promise.all(
              instance.allowedWorkspaces.map((entry) => realpath(entry)),
            )
          }
        } catch {
          resolvedPaths = false
        }
        assertCurrent()
        if (stopped) throw new Error('Channel resource is stopping')
        if (resolvedPaths) {
          const nextInstance = structuredClone(instance)
          if (nextWorkspace !== undefined) existing.workspace = nextWorkspace
          else delete existing.workspace
          if (nextAllowedWorkspaces !== undefined) existing.allowedWorkspaces = nextAllowedWorkspaces
          else delete existing.allowedWorkspaces
          existing.cfg.allowFrom = [...instance.allowFrom]
          existing.cfg.requireMention = instance.requireMention
          existing.cfg.unboundPolicy = instance.unboundPolicy ?? 'silent'
          existing.cfg.workspace = nextWorkspace ?? ''
          if (instance.agent && instance.agent !== 'default') existing.cfg.launchAgent = instance.agent
          else delete existing.cfg.launchAgent
          existing.instance = nextInstance
          existing.policyDirty = true
          await existing.bindings.reconcileWorkspacePolicy()
          existing.policyDirty = false
          continue
        }
      }
      toRestart.add(instance.id)
      currentById.delete(instance.id)
      await stopManagedRow(existing)
      assertCurrent()
      if (stopped) throw new Error('Channel resource is stopping')
      const oldLegacyFp = legacyInstanceFingerprint(existing.instance)
      if (existing.failed !== undefined && oldLegacyFp !== legacyInstanceFingerprint(instance)) {
        init.store.delete(legacyBindingKey(existing.key, oldLegacyFp))
      }
    }

    const deferredById = new Map<string, { key: string; scopeFp: string; legacyFp: string }>()
    for (const instance of nextConfig.instances) {
      if (currentById.has(instance.id)) continue
      const key = instanceStorageKey(options.owner, instance.id)
      const legacyWorkspace = await resolveLegacyWorkspace(instance)
      assertCurrent()
      if (stopped) throw new Error('Channel resource is stopping')
      const deferLegacyMigration = instance.workspace !== undefined && legacyWorkspace === undefined
      const scopeFp = bindingScopeFingerprint(instance)
      const legacyFp = legacyInstanceFingerprint(instance)
      const loaded = loadStableBindings(init.store, key, scopeFp, legacyFp, {
        ...(legacyWorkspace !== undefined ? { legacyWorkspace } : {}),
        ...(deferLegacyMigration ? { deferLegacyMigration: true } : {}),
      })
      if (loaded.deferred) deferredById.set(instance.id, { key, scopeFp, legacyFp })
    }
    options.targets?.retain(
      nextConfig.instances.map((instance) => ({
        id: instance.id,
        credentials: credentialFingerprint(instance.credentialRefs),
      })),
    )

    const ordered: RunningInstanceRow[] = []
    for (const instance of nextConfig.instances) {
      const kept = currentById.get(instance.id)
      if (kept && !toRestart.has(instance.id)) {
        ordered.push(kept)
        continue
      }
      assertCurrent()
      if (stopped) throw new Error('Channel resource is stopping')
      const deferred = deferredById.get(instance.id)
      const started = await startInstanceRow({
        provider,
        instance,
        init,
        options,
        assertCurrent,
        isStopped: () => stopped,
        inFlight,
        ensurePrivateDirectory: privateDirectory,
        onUnconfirmedShutdown: (row) => unconfirmed.add(row),
        ...(deferred
          ? {
              deferredMigration: {
                legacyKey: legacyBindingKey(deferred.key, deferred.legacyFp),
                migrate(resolvedWorkspace) {
                  loadStableBindings(init.store, deferred.key, deferred.scopeFp, deferred.legacyFp, {
                    legacyWorkspace: resolvedWorkspace,
                  })
                },
              },
            }
          : {}),
      })
      running.push(started)
      ordered.push(started)
    }
    running.splice(0, running.length, ...ordered)
  }

  let stage = 'state-directory'
  try {
    assertCurrent()
    privateDirectory(options.stateDirectory)
    stage = 'binding-store'
    const activeKeys = new Set<string>()
    const deferredLegacyKeys = new Set<string>()
    const deferredById = new Map<
      string,
      { key: string; scopeFp: string; legacyFp: string; legacyKey: string }
    >()
    for (const instance of config.instances) {
      assertCurrent()
      const key = instanceStorageKey(options.owner, instance.id)
      activeKeys.add(key)
      const legacyWorkspace = await resolveLegacyWorkspace(instance)
      assertCurrent()
      const deferLegacyMigration = instance.workspace !== undefined && legacyWorkspace === undefined
      const scopeFp = bindingScopeFingerprint(instance)
      const legacyFp = legacyInstanceFingerprint(instance)
      const loaded = loadStableBindings(init.store, key, scopeFp, legacyFp, {
        ...(legacyWorkspace !== undefined ? { legacyWorkspace } : {}),
        ...(deferLegacyMigration ? { deferLegacyMigration: true } : {}),
      })
      if (loaded.deferred) {
        const legacyKey = legacyBindingKey(key, legacyFp)
        deferredLegacyKeys.add(legacyKey)
        deferredById.set(instance.id, { key, scopeFp, legacyFp, legacyKey })
      }
    }
    // Removed connections must never resurrect an earlier session binding.
    pruneOrphanedBindings(init.store, activeKeys, assertCurrent, deferredLegacyKeys)
    options.targets?.retain(
      config.instances.map((instance) => ({
        id: instance.id,
        credentials: credentialFingerprint(instance.credentialRefs),
      })),
    )
    for (const instance of config.instances) {
      assertCurrent()
      const deferred = deferredById.get(instance.id)
      const row = await startInstanceRow({
        provider,
        instance,
        init,
        options,
        assertCurrent,
        isStopped: () => stopped,
        inFlight,
        ensurePrivateDirectory: privateDirectory,
        onUnconfirmedShutdown: (failed) => unconfirmed.add(failed),
        ...(deferred
          ? {
              deferredMigration: {
                legacyKey: deferred.legacyKey,
                migrate(resolvedWorkspace) {
                  loadStableBindings(init.store, deferred.key, deferred.scopeFp, deferred.legacyFp, {
                    legacyWorkspace: resolvedWorkspace,
                  })
                  deferredLegacyKeys.delete(deferred.legacyKey)
                },
              },
            }
          : {}),
      })
      running.push(row)
      assertCurrent()
    }
    if (config.instances.length > 0 && running.every((row) => row.failed !== undefined)) {
      const code = running[0]?.failed?.code ?? 'channel-platform'
      await stop()
      throw Object.assign(new Error('Channel startup failed'), { code })
    }
    const liveRows = () => running.filter((row) => !row.rowStopping && !row.rowEnded)
    async function findVerifiedDirectTarget(
      instanceId: string,
      session: { id: string; workspace: string },
      expected: { accountId: string } | { targetId: string },
    ) {
      if (provider.manifest.auth?.sessionBinding !== true) return undefined
      const workspace = await realpath(session.workspace)
      assertCurrent()
      const row = liveRows().find((row) => row.id === instanceId && workspaceAllowed(row, workspace))
      if (row?.active?.status().channel !== 'connected') return undefined
      const match = await discoverRowChats(row, provider.id, assertCurrent)
      assertCurrent()
      if (
        row.rowStopping ||
        row.rowEnded ||
        row.active?.status().channel !== 'connected' ||
        !workspaceAllowed(row, workspace) ||
        !match ||
        !row.bindings.isDirectChat(match.targetId, match.accountId, match.chatId) ||
        ('accountId' in expected
          ? match.accountId !== expected.accountId
          : match.targetId !== expected.targetId)
      )
        return undefined
      const view = row.bindings.view(session.id)
      const target = view.targets.find((target) => target.id === match.targetId && target.confirmed)
      if (!target) return undefined
      const [binding] = view.bindings
      const state: 'available' | 'bound' | 'conflict' =
        target.unavailable || (binding && (binding.targetId !== target.id || binding.mode !== 'sync'))
          ? 'conflict'
          : binding?.state === 'active'
            ? 'bound'
            : 'available'
      return { row, workspace, targetId: target.id, chatId: match.chatId, version: view.version, state }
    }
    init.ready()
    return {
      async session(session) {
        assertCurrent()
        let workspace: string | undefined
        if (session.workspace) {
          try {
            workspace = await realpath(session.workspace)
          } catch {
            workspace = undefined
          }
        }
        assertCurrent()
        if (workspace === undefined) {
          return {
            instances: liveRows().flatMap((row) => {
              const view = row.bindings.view(session.id)
              if (view.bindings.length === 0) return []
              return [projectSessionInstance(row, { ...view, targets: [] })]
            }),
          }
        }
        const eligible = liveRows().filter((row) => workspaceAllowed(row, workspace))
        await Promise.all(eligible.map((row) => discoverRowChats(row, provider.id, assertCurrent)))
        assertCurrent()
        return {
          instances: liveRows().flatMap((row) => {
            const view = row.bindings.view(session.id)
            if (workspaceAllowed(row, workspace)) return [projectSessionInstance(row, view)]
            if (view.bindings.length === 0) return []
            return [projectSessionInstance(row, { ...view, targets: [] })]
          }),
        }
      },
      sessionAttachments(sessionId) {
        assertCurrent()
        return stopped
          ? []
          : buildSessionAttachments(
              liveRows(),
              sessionId,
              assertCurrent,
              () => stopped,
              options.preSendUnavailable,
            )
      },
      async binding(action, input, session) {
        assertCurrent()
        if (action === 'unbind') {
          const row = liveRows().find((row) => row.id === input.instanceId)
          if (!row) throw new Error('Channel workspace differs from session')
          let workspace: string | undefined
          if (session.workspace) {
            try {
              workspace = await realpath(session.workspace)
            } catch {
              workspace = undefined
            }
          }
          assertCurrent()
          const view = await row.bindings.change(action, input, session.id)
          return workspace === undefined || !workspaceAllowed(row, workspace)
            ? { ...view, targets: [] }
            : view
        }
        const workspace = await realpath(session.workspace)
        const row = liveRows().find((row) => row.id === input.instanceId && workspaceAllowed(row, workspace))
        if (!row) throw new Error('Channel workspace differs from session')
        if (input.firstMessage && !input.requireReady)
          throw new Error('Initial input requires a verified binding')
        if (!input.requireReady) return row.bindings.change(action, input, session.id, workspace)
        const runner = row.active
        const match =
          input.targetId &&
          (await findVerifiedDirectTarget(input.instanceId, session, {
            targetId: input.targetId,
          }))
        if (!match || match.row !== row || row.active !== runner || match.state !== 'available')
          throw new Error('Channel direct chat changed before it could be bound')
        if (input.firstMessage && input.firstMessage.chatId !== match.chatId)
          throw new Error('Initial channel message does not match the verified direct chat')
        const assertReady = (targetId: string) => {
          if (row.active !== runner || !channelBindingReady(row.bindings, session.id, targetId, workspace))
            throw new Error('Channel routing lane unavailable')
        }
        return await row.bindings.change(action, { ...input, assertReady }, session.id, workspace)
      },
      async verifiedDirectTarget(instanceId, accountId, session) {
        const match = await findVerifiedDirectTarget(instanceId, session, { accountId })
        if (!match) return undefined
        return { targetId: match.targetId, version: match.version, state: match.state }
      },
      async verifiedDirectBinding(instanceId, targetId, session) {
        const match = await findVerifiedDirectTarget(instanceId, session, { targetId })
        if (
          match?.state !== 'bound' ||
          !channelBindingReady(match.row.bindings, session.id, targetId, match.workspace)
        )
          return false
        await match.row.bindings.retryFirstMessage(session.id, targetId)
        return channelBindingReady(match.row.bindings, session.id, targetId, match.workspace)
      },
      status() {
        assertCurrent()
        return {
          provider: provider.id,
          ...(reconfiguringCount > 0 ? { reconfiguring: true } : {}),
          instances: liveRows().map((row) => ({
            id: row.id,
            ...(row.instance.label !== undefined ? { label: row.instance.label } : {}),
            mode: row.instance.mode ?? 'shared',
            unboundPolicy: row.instance.unboundPolicy ?? 'silent',
            connection: row.active?.status() ?? null,
            ...(row.failed ? { recovery: true, failed: row.failed } : {}),
            ...row.bindings.summary({ includeTargets: !row.failed }),
            pairings: (options.targets?.pairings(row.id) ?? []) as import('@agnes/protocol').JsonValue[],
          })),
        }
      },
      async reconfigure(nextConfig) {
        assertCurrent()
        if (stopped) throw new Error('Channel resource is stopping')
        if (unconfirmed.size > 0) throw new Error('channel shutdown could not be confirmed')
        validateChannelConfiguration(provider, nextConfig, options.stateDirectory)
        const desired = structuredClone(nextConfig)
        reconfiguringCount++
        try {
          const task = reconcileQueue
            .catch(() => undefined)
            .then(async () => {
              assertCurrent()
              if (stopped) throw new Error('Channel resource is stopping')
              await applyReconfigure(desired)
            })
          reconcileQueue = task
          await task
        } finally {
          reconfiguringCount--
        }
      },
      ...(typeof provider.startAuth === 'function'
        ? {
            startAuth(input) {
              assertCurrent()
              return provider.startAuth!(input)
            },
          }
        : {}),
    }
  } catch (error) {
    await stop()
    const existingCode = (error as { code?: string } | null)?.code
    if (typeof existingCode === 'string' && existingCode.startsWith('channel-')) throw error
    if (existingCode === 'E_CONNECT_FAILED') stage = 'platform'
    // Fixed phase only: platform exceptions may contain tokens, URLs or response bodies.
    throw Object.assign(new Error('Channel startup failed'), { code: `channel-${stage}` })
  } finally {
    if (stopped) init.signal.removeEventListener('abort', aborted)
  }
}

function privateDirectory(path: string): void {
  try {
    createPrivateDirectorySync(path)
  } catch (error) {
    const stat = lstatSync(path)
    if (!stat.isDirectory() || stat.isSymbolicLink() || !hasPrivateDaclSync(path)) throw error
  }
}

function projectSessionInstance(row: RunningInstanceRow, view: ReturnType<ChannelBindings['view']>) {
  return {
    id: row.id,
    ...(row.instance.label !== undefined ? { label: row.instance.label } : {}),
    mode: row.instance.mode ?? 'shared',
    unboundPolicy: row.instance.unboundPolicy ?? 'silent',
    connection: row.active?.status() ?? null,
    adapterCapabilities: adapterCapabilitiesOf(row),
    ...(row.failed ? { recovery: true, failed: row.failed } : {}),
    ...view,
  }
}

function adapterCapabilitiesOf(row: RunningInstanceRow) {
  const adapter = row.adapter
  const live = Boolean(adapter && !row.failed && !row.rowStopping && !row.rowEnded)
  const caps = live && adapter ? adapter.capabilities() : undefined
  return {
    read: {
      messages: caps?.read?.messages === true && typeof adapter?.fetchMessages === 'function',
      threads: caps?.read?.threads === true && typeof adapter?.listThread === 'function',
      history: caps?.read?.history === true && typeof adapter?.listHistory === 'function',
      chats: caps?.read?.chats === true && typeof adapter?.listChats === 'function',
      members: caps?.read?.members === true && typeof adapter?.listMembers === 'function',
    },
    send: live,
  }
}

const SESSION_READ_METHODS = ['fetchMessages', 'listThread', 'listHistory', 'listMembers'] as const

function buildSessionAttachments(
  rows: readonly RunningInstanceRow[],
  sessionId: string,
  assertCurrent: () => void,
  isStopped: () => boolean,
  preSendUnavailable?: (message: string) => Error,
): readonly ChannelSessionAttachment[] {
  const unavailable = (message: string): Error =>
    preSendUnavailable ? preSendUnavailable(message) : channelUnavailableError(message)
  const out: ChannelSessionAttachment[] = []
  for (const row of rows) {
    if (row.failed || !row.adapter || !row.active) continue
    const activeBindings = row.bindings.activeForSession(sessionId)
    if (activeBindings.length === 0) continue
    const adapterCapabilities = row.adapter.capabilities()
    for (const binding of activeBindings) {
      out.push({
        instanceId: row.id,
        ...(row.instance.label !== undefined ? { instanceLabel: row.instance.label } : {}),
        targetId: binding.targetId,
        chatId: binding.chatId,
        chatLabel: binding.chatLabel,
        ...(binding.chatType ? { chatType: binding.chatType } : {}),
        ...(binding.accountId ? { accountId: binding.accountId } : {}),
        ...(binding.threadId ? { threadId: binding.threadId } : {}),
        mode: binding.mode,
        capabilities: binding.capabilities,
        adapterCapabilities,
        connected: () =>
          !isStopped() &&
          !row.rowStopping &&
          !row.rowEnded &&
          !row.failed &&
          row.active?.status().channel === 'connected',
        reads() {
          const current = row.adapter
          const channel = row.active?.status().channel
          if (
            !current ||
            isStopped() ||
            row.failed ||
            row.rowStopping ||
            row.rowEnded ||
            channel === 'auth-expired' ||
            channel === 'stopped'
          )
            return {}
          const reads: Partial<Pick<ChannelAdapter, (typeof SESSION_READ_METHODS)[number]>> = {}
          for (const name of SESSION_READ_METHODS) {
            const fn = current[name]
            if (typeof fn === 'function') Object.assign(reads, { [name]: fn.bind(current) })
          }
          return reads
        },
        async post(text, deliveryKey) {
          const runner = row.active
          if (!runner) throw unavailable('Channel instance is unavailable')
          const liveTarget = (): ChatTarget => {
            const channel = runner.status().channel
            if (
              isStopped() ||
              row.rowStopping ||
              row.rowEnded ||
              row.failed ||
              row.active !== runner ||
              channel === 'auth-expired' ||
              channel === 'stopped'
            )
              throw unavailable('Channel instance is unavailable')
            try {
              assertCurrent()
            } catch {
              throw unavailable('Channel instance is unavailable')
            }
            const live = row.bindings
              .activeForSession(sessionId)
              .find(
                (item) =>
                  item.capabilities.postMessage &&
                  item.deliveryEpoch === binding.deliveryEpoch &&
                  (binding.deliveryEpoch !== undefined || item.targetId === binding.targetId),
              )
            if (!live) throw unavailable('Channel binding is unavailable')
            return {
              chatId: live.chatId,
              ...(live.accountId ? { accountId: live.accountId } : {}),
              ...(live.chatType ? { chatType: live.chatType } : {}),
              ...(live.threadId ? { threadId: live.threadId } : {}),
            }
          }
          const target = liveTarget()
          let dispatched = false
          try {
            return await runner.sendMessage(
              target,
              { blocks: [{ kind: 'text', markdown: text }] },
              deliveryKey,
              () => {
                const current = liveTarget()
                dispatched = true
                return current
              },
            )
          } catch (error) {
            if (!dispatched) throw error
            throw new Error('Channel post failed after dispatch', { cause: error })
          }
        },
      })
    }
  }
  return out
}

function channelUnavailableError(message: string): Error & { data: { code: 'CHANNEL_UNAVAILABLE' } } {
  return Object.assign(new Error(message), { data: { code: 'CHANNEL_UNAVAILABLE' as const } })
}

async function resolveLegacyWorkspace(instance: ChannelInstance): Promise<string | undefined> {
  if (instance.workspace === undefined) return undefined
  try {
    return await realpath(instance.workspace)
  } catch {
    return undefined
  }
}
