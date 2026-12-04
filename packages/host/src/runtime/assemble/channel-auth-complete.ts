import { realpath } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import type { ChannelConfiguration, ChannelInstance, ChannelRuntime, Logger } from '@agnes/extension-api'
import type { ChannelAuthProviderEntry } from '@agnes/host-extensions/profile/channel-auth'
import { configurationRevision, sha256Hex } from '@agnes/protocol'
import type { ProcessServices } from './process-services.js'
import type { SessionChannelControl } from './session-channels.js'

class BindingConflict extends Error {}

function connectionInfo(runtime: ChannelRuntime, instanceId: string) {
  const rows = runtime.status().instances
  if (!Array.isArray(rows)) return undefined
  return (
    rows as Array<{
      id: string
      version: number
      connection?: { channel?: string } | null
      recovery?: boolean
      bindings?: Array<{ sessionId: string; targetId: string; state: string }>
    }>
  ).find((row) => row.id === instanceId)
}

async function workspacePermitsRefresh(instance: ChannelInstance, workspace: string): Promise<boolean> {
  if (instance.mode === 'dedicated') return false
  const paths =
    instance.allowedWorkspaces ??
    (instance.mode === undefined && instance.unboundPolicy === undefined && instance.workspace
      ? [instance.workspace]
      : [])
  return paths.length === 0 || (await Promise.all(paths.map((path) => realpath(path)))).includes(workspace)
}

export function createChannelAuthCompletion(
  proc: ProcessServices,
  channels: SessionChannelControl,
  log: Logger,
) {
  const pending = new Set<string>()
  return async (
    entry: ChannelAuthProviderEntry,
    session: { id: string; workspace: string },
    step: { attemptId: string; credentialRefs: Record<string, string>; accountMeta?: { accountId?: string } },
    signal: AbortSignal,
    commit: () => void,
  ): Promise<{ instanceId: string } | { code: string }> => {
    const config = entry.sessionBinding
    const refs = Object.values(step.credentialRefs)
    const accountId = step.accountMeta?.accountId
    let retained = false
    let committed = false
    let locked = false
    let change: { previous: ChannelConfiguration; next: ChannelConfiguration; instanceId: string } | undefined
    let bindingTargetId: string | undefined
    const fence = () => {
      signal.throwIfAborted()
      entry.assertCurrent()
    }
    const currentRuntime = async () => {
      fence()
      const runtime = await proc.profileManaged
        .activeResource<ChannelRuntime>(entry.extension, 'channel')
        ?.get()
      fence()
      return runtime
    }

    try {
      if (!config || !accountId) throw new Error('Channel did not report a verified account')
      fence()
      // Two scans for one provider must never turn the same identity into two listening instances.
      if (pending.has(entry.extension)) throw new Error('Channel authentication is already completing')
      pending.add(entry.extension)
      locked = true
      const key = config.accountKey(step.credentialRefs)
      if (!key) throw new Error('Channel credential identity unavailable')
      await proc.profileManaged.settle()
      fence()
      if (config.status().code === 'shutdown-unconfirmed') throw new Error('Channel shutdown unconfirmed')
      const previous = config.configuration()
      const matches = previous.instances.filter(
        (instance) => config.accountKey(instance.credentialRefs) === key,
      )
      if (matches.length > 1) throw new BindingConflict()
      const [existing] = matches
      const instanceId = existing?.id ?? `qr-${sha256Hex(key).slice(0, 32)}`
      let target: Awaited<ReturnType<NonNullable<ChannelRuntime['verifiedDirectTarget']>>>
      if (existing) {
        const runtime = await currentRuntime()
        const info = runtime && connectionInfo(runtime, instanceId)
        if (info?.bindings?.some((binding) => binding.sessionId !== session.id)) throw new BindingConflict()
        target = await runtime?.verifiedDirectTarget?.(instanceId, accountId, session)
        if (!target) {
          if (!(await workspacePermitsRefresh(existing, session.workspace)))
            throw new Error('Existing channel is unavailable in this workspace')
          const active = await currentRuntime()
          const live = active && connectionInfo(active, instanceId)
          const status = config.status()
          const failed = active
            ? live?.connection?.channel === 'auth-expired' ||
              (live?.recovery === true && live.connection === null)
            : status.state === 'failed' && status.code !== 'shutdown-unconfirmed'
          if (!failed || config.canRefreshCredentials?.(existing) !== true)
            throw new Error('Existing channel cannot be refreshed')
        }
      } else if (previous.instances.some((instance) => instance.id === instanceId)) {
        throw new BindingConflict()
      }
      if (!target) {
        const instance: ChannelInstance = existing
          ? { ...existing, credentialRefs: { ...existing.credentialRefs, ...step.credentialRefs } }
          : {
              id: instanceId,
              mode: 'shared',
              allowedWorkspaces: [session.workspace],
              unboundPolicy: 'silent',
              credentialRefs: step.credentialRefs,
              allowFrom: [],
              requireMention: false,
            }
        const next = {
          instances: existing
            ? previous.instances.map((row) => (row === existing ? instance : row))
            : [...previous.instances, instance],
        }
        fence()
        change = { previous, next, instanceId }
        retained = true
        await config.configure(next, configurationRevision(previous))
        const deadline = Date.now() + 10_000
        do {
          const active = await currentRuntime()
          target = await active?.verifiedDirectTarget?.(instanceId, accountId, session)
          if (target) break
          const info = active && connectionInfo(active, instanceId)
          if (
            config.status().state === 'failed' ||
            info?.recovery ||
            info?.connection?.channel === 'auth-expired' ||
            info?.connection?.channel === 'stopped'
          )
            break
          await delay(250, undefined, { signal })
        } while (Date.now() < deadline)
      }
      fence()
      if (configurationRevision(config.configuration()) !== configurationRevision(change?.next ?? previous))
        throw new Error('Channel configuration changed')
      if (!target) throw new Error('Direct chat unavailable')
      if (target.state === 'conflict') throw new BindingConflict()
      commit()
      if (target.state === 'available') {
        bindingTargetId = target.targetId
        await channels.bind(
          {
            sessionId: session.id,
            extension: entry.extension,
            instanceId,
            targetId: target.targetId,
            expectedVersion: target.version,
            commandId: `channel-qr:${step.attemptId}`,
            mode: 'sync',
            verbosity: 'concise',
          },
          { kind: 'local' },
          { workspace: session.workspace },
        )
      }
      committed = true
      return { instanceId }
    } catch (error) {
      return { code: error instanceof BindingConflict ? 'binding-conflict' : 'binding-unavailable' }
    } finally {
      if (change && config && !committed) {
        try {
          const current = config.configuration()
          const revision = configurationRevision(current)
          if (revision === configurationRevision(change.next)) {
            const active = await proc.profileManaged
              .activeResource<ChannelRuntime>(entry.extension, 'channel')
              ?.get()
            if (active) {
              const info = connectionInfo(active, change.instanceId)
              const binding = info?.bindings?.find(
                (item) =>
                  item.sessionId === session.id &&
                  item.targetId === bindingTargetId &&
                  item.state === 'pending',
              )
              if (info && binding) {
                await channels.unbind(
                  {
                    sessionId: session.id,
                    extension: entry.extension,
                    instanceId: change.instanceId,
                    expectedVersion: info.version,
                    commandId: `channel-qr-undo:${step.attemptId}`,
                  },
                  { kind: 'local' },
                  { workspace: session.workspace },
                )
              }
              // Preserve active bindings if the outcome could have reached durable storage.
              if (connectionInfo(active, change.instanceId)?.bindings?.length === 0)
                await config.configure(change.previous, revision)
            } else if (!bindingTargetId) {
              await config.configure(change.previous, revision)
            }
          }
          retained = config
            .configuration()
            .instances.some((instance) =>
              Object.values(instance.credentialRefs).some((ref) => refs.includes(ref)),
            )
        } catch {
          log.warn('Could not reconcile credentials after channel binding', { extension: entry.extension })
        }
      }
      if (!retained) {
        try {
          await proc.channelAuth.discardCredentials(refs)
        } catch {
          log.warn('Could not discard unused channel authentication credentials', {
            extension: entry.extension,
          })
        }
      }
      if (locked) pending.delete(entry.extension)
    }
  }
}
