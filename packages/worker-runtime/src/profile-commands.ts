import { join } from 'node:path'
import {
  additiveServiceGuard,
  agnesHome,
  enqueueSystemInput,
  type Host,
  type HostSession,
  isValidNavigationCardPackageId,
  SessionEnvironmentStore,
} from '@agnes/host'
import {
  type Actor,
  type NavigationCardPayload,
  parseNavigationCardProjection,
  parseSessionEnvironment,
  rpcError,
  sha256Hex,
} from '@agnes/protocol'
import type { WorkerCommandFrame } from './frames.js'
import { profileStreamEndpoint } from './profile-stream-server.js'

function parseBoundNavigationCard(
  raw: unknown,
): { packageId: string; card: NavigationCardPayload } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const proto = Object.getPrototypeOf(raw)
  if (proto !== Object.prototype && proto !== null) return undefined
  const record = raw as { packageId?: unknown; card?: unknown }
  if (!isValidNavigationCardPackageId(record.packageId)) return undefined
  const parsed = parseNavigationCardProjection(record.card)
  return parsed.ok ? { packageId: record.packageId, card: parsed.value } : undefined
}

export async function deliverBoundSystemInput(
  session: HostSession,
  host: Host,
  p: Record<string, unknown>,
): Promise<number> {
  if (
    session.closingOrClosed ||
    p.targetActorId !== session.d.actor.id ||
    (p.targetActorOrg !== undefined && p.targetActorOrg !== session.d.actor.org) ||
    p.laneId !== session.lane ||
    p.generationId !== (host.sessionGeneration?.(session.key) ?? host.profile.hash)
  )
    throw rpcError('CAPABILITY_DENIED')
  const navigationCard = parseBoundNavigationCard(p.navigationCard)
  return enqueueSystemInput(
    session,
    String(p.commandId),
    p.system as import('@agnes/protocol').SystemInput,
    p.actor as Actor,
    new AbortController().signal,
    'next-turn',
    false,
    navigationCard,
  )
}

export async function profileServiceCommand(
  host: Host | undefined,
  cmd: WorkerCommandFrame,
  aborts: Map<string, AbortController>,
): Promise<unknown> {
  const p = cmd.params
  switch (cmd.method) {
    case 'configuration.refreshMedia':
      if (!host?.refreshMediaCredentials) throw new Error('media refresh requires an assembled Host')
      await host.refreshMediaCredentials()
      return { ok: true }
    case 'channels.clear':
      if (!host?.clearChannelState || typeof p.packageId !== 'string') throw rpcError('CAPABILITY_DENIED')
      host.clearChannelState(p.packageId)
      return {}
    case 'channels.catalog':
      if (!host?.channelCatalog) throw rpcError('CAPABILITY_DENIED')
      return host.channelCatalog()
    case 'channels.pairing':
      if (!host?.channelPairing) throw rpcError('CAPABILITY_DENIED')
      return host.channelPairing(
        p as unknown as import('@agnes/protocol').AppServerMethods['_agnes/v1/channels.pairing']['params'],
      )
    case 'channels.auth.start':
      if (!host?.channelAuth) throw rpcError('CAPABILITY_DENIED')
      if (p.newSessionAttemptId !== undefined && typeof p.newSessionAttemptId !== 'string')
        throw rpcError('INVALID_PARAMS')
      return host.channelAuth.start(
        p as unknown as Parameters<typeof host.channelAuth.start>[0],
        typeof p.workspace === 'string' ? p.workspace : undefined,
        p.newSessionAttemptId,
      )
    case 'channels.auth.poll':
      if (!host?.channelAuth) throw rpcError('CAPABILITY_DENIED')
      return host.channelAuth.poll(
        p as unknown as Parameters<typeof host.channelAuth.poll>[0],
        typeof p.workspace === 'string' ? p.workspace : undefined,
      )
    case 'channels.auth.submitCode':
      if (!host?.channelAuth) throw rpcError('CAPABILITY_DENIED')
      return host.channelAuth.submitCode(
        p as unknown as Parameters<typeof host.channelAuth.submitCode>[0],
        typeof p.workspace === 'string' ? p.workspace : undefined,
      )
    case 'channels.auth.cancel':
      if (!host?.channelAuth) throw rpcError('CAPABILITY_DENIED')
      return host.channelAuth.cancel(p as unknown as Parameters<typeof host.channelAuth.cancel>[0])
    case 'channels.auth.commitNew': {
      if (!host?.channelAuth) throw rpcError('CAPABILITY_DENIED')
      const { attemptId, sessionId, workspace } = p
      if (typeof attemptId !== 'string' || typeof sessionId !== 'string' || typeof workspace !== 'string')
        throw rpcError('INVALID_PARAMS')
      return host.channelAuth.commitNew({ attemptId, sessionId, workspace })
    }
    case 'channels.auth.checkNew': {
      if (!host?.channelAuth) throw rpcError('CAPABILITY_DENIED')
      const { sessionId, workspace, extension, instanceId, targetId } = p
      if (
        typeof sessionId !== 'string' ||
        typeof workspace !== 'string' ||
        typeof extension !== 'string' ||
        typeof instanceId !== 'string' ||
        typeof targetId !== 'string'
      )
        throw rpcError('INVALID_PARAMS')
      return host.channelAuth.checkNew({ sessionId, workspace, extension, instanceId, targetId })
    }
    case 'channels.receipts':
      if (!host?.channelReceipts) throw rpcError('CAPABILITY_DENIED')
      return host.channelReceipts(p)
    case 'channels.session.list':
      if (!host?.sessionChannels) throw rpcError('CAPABILITY_DENIED')
      return host.sessionChannels.list(
        p.params as import('@agnes/protocol').AppServerMethods['_agnes/v1/session.channels.list']['params'],
        p.credential,
        typeof p.workspace === 'string' ? { workspace: p.workspace } : undefined,
      )
    case 'channels.session.bind':
      if (!host?.sessionChannels) throw rpcError('CAPABILITY_DENIED')
      return host.sessionChannels.bind(
        p.params as import('@agnes/protocol').AppServerMethods['_agnes/v1/session.channels.bind']['params'],
        p.credential,
        typeof p.workspace === 'string' ? { workspace: p.workspace } : undefined,
      )
    case 'channels.session.update':
      if (!host?.sessionChannels) throw rpcError('CAPABILITY_DENIED')
      return host.sessionChannels.update(
        p.params as import('@agnes/protocol').AppServerMethods['_agnes/v1/session.channels.update']['params'],
        p.credential,
        typeof p.workspace === 'string' ? { workspace: p.workspace } : undefined,
      )
    case 'channels.session.unbind':
      if (!host?.sessionChannels) throw rpcError('CAPABILITY_DENIED')
      return host.sessionChannels.unbind(
        p.params as import('@agnes/protocol').AppServerMethods['_agnes/v1/session.channels.unbind']['params'],
        p.credential,
        typeof p.workspace === 'string' ? { workspace: p.workspace } : undefined,
      )
    case 'channels.detachSession':
      if (!host?.detachSessionChannels || typeof p.sessionId !== 'string') throw rpcError('CAPABILITY_DENIED')
      await host.detachSessionChannels(p.sessionId, typeof p.workspace === 'string' ? p.workspace : undefined)
      return {}
    case 'profileManaged.status': {
      const manager = host?.profileServices?.managed
      if (!manager) throw rpcError('CAPABILITY_DENIED')
      await manager.settle().catch(() => undefined)
      return {
        resources: manager
          .statuses(String(p.packageId))
          .map(({ id, state, code }) => ({ id, state, ...(code ? { code } : {}) })),
      }
    }
    case 'profileManaged.modelUsage':
      if (!host?.profileServices?.modelUsage) throw rpcError('CAPABILITY_DENIED')
      return host.profileServices.modelUsage(String(p.packageId))
    case 'profileManaged.superagentUpgradeSessions': {
      if (
        !host?.profileServices?.managed ||
        typeof p.integrity !== 'string' ||
        typeof p.incarnation !== 'string'
      )
        throw rpcError('CAPABILITY_DENIED')
      // This fixed release service supplies the roster; a caller cannot claim sessions by prefix.
      const service = await host.profileServices.managed.currentValue<{ upgradeSessionIds(): string[] }>(
        `plugin/${sha256Hex('ext:agnes.superagent/main').slice(0, 16)}`,
        'superagent',
        p.integrity,
        p.incarnation,
      )
      return service.upgradeSessionIds()
    }
    case 'sessionEnvironment.write':
    case 'sessionEnvironment.release': {
      if (!host || typeof p.sessionKey !== 'string') throw rpcError('CAPABILITY_DENIED')
      const store = new SessionEnvironmentStore(join(agnesHome(process.env), 'profiles', host.profile.name))
      if (cmd.method === 'sessionEnvironment.release') store.release(p.sessionKey)
      else store.write(p.sessionKey, parseSessionEnvironment(p.environment))
      return {}
    }
    case 'profileStreams.endpoint':
      if (!host) throw rpcError('CAPABILITY_DENIED')
      return profileStreamEndpoint(host, String(p.origin), p.additive)
    case 'boundWake.resolve':
      if (!host?.profileServices) throw rpcError('CAPABILITY_DENIED')
      return host.profileServices.resolveWake(String(p.bindingId), p.credential)
    case 'boundWake.read':
      if (!host?.profileServices) throw rpcError('CAPABILITY_DENIED')
      return host.profileServices.readWake(String(p.bindingId))
    case 'boundWake.require':
      if (!host?.profileServices) throw rpcError('CAPABILITY_DENIED')
      return host.profileServices.requireWake(String(p.bindingId))
    case 'profileService.identity':
    case 'profileService.authorizeControl':
    case 'profileService.call':
    case 'profileService.readOperation':
    case 'profileService.listDecisions':
    case 'profileService.answerDecision': {
      if (!host?.profileServices) throw rpcError('CAPABILITY_DENIED')
      const method = cmd.method.slice('profileService.'.length)
      if (method === 'identity')
        return host.profileServices.serviceIdentity(
          p.call as import('@agnes/protocol').ProfileServiceCallParams,
          p.credential,
        )
      if (method === 'authorizeControl')
        return host.profileServices.authorizeControl(
          p.call as import('@agnes/protocol').ProfileServiceOperationParams,
          p.credential,
        )
      if (method === 'listDecisions') return host.profileServices.listDecisionState(p.credential)
      if (method === 'answerDecision')
        return host.profileServices.answerDecision(
          p.call as import('@agnes/protocol').ProfileDecisionAnswerParams,
          p.credential,
        )
      const proof = p.additiveUi
      const approvalScope = (() => {
        if (proof === undefined) return
        if (
          !proof ||
          typeof proof !== 'object' ||
          !('rowId' in proof) ||
          typeof proof.rowId !== 'string' ||
          !('bindingDigest' in proof) ||
          typeof proof.bindingDigest !== 'string'
        )
          throw rpcError('CAPABILITY_DENIED')
        return {
          rowId: proof.rowId,
          bindingDigest: proof.bindingDigest,
          guard: additiveServiceGuard(host, proof),
        }
      })()
      if (method === 'readOperation')
        return host.profileServices.readOperation(
          p.call as import('@agnes/protocol').ProfileServiceOperationParams,
          p.credential,
          approvalScope,
        )
      const callId = String(p.callId)
      if (!callId || aborts.has(callId)) throw rpcError('CAPABILITY_DENIED')
      const controller = new AbortController()
      aborts.set(callId, controller)
      try {
        return await host.profileServices.call(
          p.call as import('@agnes/protocol').ProfileServiceCallParams,
          p.credential,
          controller.signal,
          approvalScope,
        )
      } finally {
        aborts.delete(callId)
      }
    }
    default:
      throw rpcError('CAPABILITY_DENIED')
  }
}

export const isProfileCommand = (method: string) =>
  method === 'configuration.refreshMedia' ||
  [
    'channels.',
    'profileManaged.',
    'profileStreams.',
    'profileService.',
    'boundWake.',
    'sessionEnvironment.',
  ].some((prefix) => method.startsWith(prefix))
