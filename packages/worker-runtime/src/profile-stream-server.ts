import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { agnesHome, type Host, hostInspectionSource } from '@agnes/host'
import { encodeRuntimeTargetArtifact } from '@agnes/plugin-runtime/host'
import {
  createPluginStreamBroker,
  createPluginStreamGateway,
  createRosterStreamAuthorizer,
  type StreamPrincipal,
} from '@agnes/plugin-streams'
import type { ClientModuleRosterRow, ExtensionCallParams } from '@agnes/protocol'
import { jcs, validateActor } from '@agnes/protocol'
import type { SupervisorToWorker } from './frames.js'
import {
  type AdditiveStreamLease,
  createProfileAdditiveStreamAuthority,
  type ProfileAdditiveStreamAuthority,
} from './profile-stream-authority.js'

type StreamAddress = { host: string; port: number; proof: string }
type Endpoint = {
  opening: Promise<{ address: StreamAddress; activeBindings(): ReadonlySet<string> }>
  authority: ProfileAdditiveStreamAuthority
}
const endpoints = new WeakMap<Host, Map<string, Endpoint>>()
const lastGlobalNotice = new WeakMap<Host, number>()

export function invalidateProfileStreamAuthority(host: Host, packageId?: string): void {
  for (const endpoint of endpoints.get(host)?.values() ?? []) endpoint.authority.invalidate(packageId)
}

export function dispatchStreamInvalidation(
  host: Host | undefined,
  frame: SupervisorToWorker,
  send: (reply: unknown) => void,
): boolean {
  if (
    !('kind' in frame) ||
    frame.kind !== 'command' ||
    'sessionKey' in frame ||
    frame.method !== 'profileStreams.invalidate'
  )
    return false
  const { packageId, globalEpoch } = frame.params
  if (!host) throw new Error('additive-ui-stream-refused')
  if (packageId === undefined) {
    if (typeof globalEpoch !== 'number' || !Number.isSafeInteger(globalEpoch) || globalEpoch < 1)
      throw new Error('additive-ui-stream-refused')
    lastGlobalNotice.set(host, Math.max(lastGlobalNotice.get(host) ?? 0, globalEpoch))
  } else if (typeof packageId !== 'string') throw new Error('additive-ui-stream-refused')
  invalidateProfileStreamAuthority(host, packageId)
  send({ kind: 'reply', requestId: frame.requestId, result: {} })
  return true
}

export function profileBackendRows(
  host: Host | undefined,
  generation: number,
  params: Record<string, unknown>,
) {
  const snapshot = host?.runtimeTargetSnapshot?.()
  if (!host || !snapshot || params.generation !== generation) throw new Error('additive-backend-unavailable')
  const digest = encodeRuntimeTargetArtifact(snapshot).digest
  if (params.digest !== digest) throw new Error('additive-backend-unavailable')
  const report = hostInspectionSource(host).ordinaryConvergence()
  if (!report.ok) throw new Error('additive-backend-unavailable')
  return {
    digest,
    generation,
    rows: report.rows
      .filter((row) => row.state === 'active' && !row.id.startsWith('web:'))
      .map(({ id }) => id),
  }
}

/** Private loopback transport for the launcher. Neither its proof nor endpoint goes to the browser. */
export async function profileStreamEndpoint(host: Host, origin: string, additive?: unknown) {
  // An older endpoint frame may have waited behind the worker's command admission gate.
  if (
    additive !== undefined &&
    (!additive ||
      typeof additive !== 'object' ||
      !('globalEpoch' in additive) ||
      typeof additive.globalEpoch !== 'number' ||
      !Number.isSafeInteger(additive.globalEpoch) ||
      additive.globalEpoch < (lastGlobalNotice.get(host) ?? 0))
  )
    throw new Error('additive-ui-stream-refused')
  let entries = endpoints.get(host)
  if (!entries) {
    entries = new Map()
    endpoints.set(host, entries)
  }
  let endpoint = entries.get(origin)
  if (!endpoint) {
    if (entries.size >= 4) throw new Error('stream-endpoint-limit')
    const lifetime = new AbortController()
    const authority = createProfileAdditiveStreamAuthority(
      {
        profile: host.profile.name,
        profileDirectory: join(agnesHome(process.env), 'profiles', host.profile.name),
        runtimeTargetSnapshot: () => host.runtimeTargetSnapshot?.(),
        ordinaryConvergence: () => hostInspectionSource(host).ordinaryConvergence(),
      },
      lifetime.signal,
    )
    const opening = start(host, origin, lifetime, authority)
    endpoint = { opening, authority }
    entries.set(origin, endpoint)
    void opening.catch(() => {
      lifetime.abort()
      entries?.delete(origin)
    })
  }
  if (additive === undefined) return (await endpoint.opening).address
  const generation = endpoint.authority.generation()
  const { address, activeBindings } = await endpoint.opening
  const proof = await endpoint.authority.publish(additive, activeBindings, generation)
  return { ...address, proof }
}
async function start(
  host: Host,
  origin: string,
  lifetime: AbortController,
  authority: Endpoint['authority'],
) {
  const proof = randomBytes(32).toString('hex')
  const rows = new WeakMap<StreamPrincipal, ClientModuleRosterRow>()
  const relays = new WeakMap<StreamPrincipal, { proof: string; lease?: AdditiveStreamLease }>()
  const registrations = new Map<
    string,
    { activationId: string; release(): void; assert(): void; abort: AbortController; legacy: boolean }
  >()
  const runtime = () => {
    const current = host.profileServices,
      streams = current?.streams
    if (!current || !streams) throw new Error('streams-unavailable')
    return { ...current, streams }
  }
  const profile = runtime()
  function reconcileRegistrations(legacy: boolean): void {
    for (const [key, entry] of registrations) {
      if (entry.legacy !== legacy) continue
      try {
        entry.assert()
      } catch {
        entry.abort.abort()
        entry.release()
        registrations.delete(key)
      }
    }
  }
  let legacyTimer: ReturnType<typeof setInterval> | undefined
  const broker = createPluginStreamBroker({
    async resolveRegistration(principal, request) {
      const relay = relays.get(principal)
      // The broker already holds the pending binding by the time it calls this resolver.
      if (relay) relay.lease = authority.beginRelay(relay.proof, request)
      else if (request.client?.bindingDigest !== undefined) throw new Error('additive-ui-stream-refused')
      const entry = runtime().streams.describe(request.owner, request.name)
      const legacy = request.client?.bindingDigest === undefined
      if (legacy && !legacyTimer) {
        legacyTimer = setInterval(() => reconcileRegistrations(true), 100)
        legacyTimer.unref()
      }
      const key = `${request.owner}/${request.name}`,
        old = registrations.get(key)
      if (old?.activationId === entry.activationId) {
        old.assert()
        old.legacy ||= legacy
        return
      }
      old?.abort.abort()
      old?.release()
      const abort = new AbortController()
      const signal = AbortSignal.any([entry.signal, abort.signal, lifetime.signal])
      const release = broker.register({
        ...entry,
        handler: (input, context) => entry.handler(input, { ...context, origin }),
        signal,
      })
      const registration = {
        activationId: entry.activationId,
        release,
        assert: entry.assertCurrent,
        abort,
        legacy,
      }
      registrations.set(key, registration)
      signal.addEventListener(
        'abort',
        () => {
          if (registrations.get(key) === registration) registrations.delete(key)
        },
        { once: true },
      )
    },
    authorize: createRosterStreamAuthorizer({
      async resolve(principal, request, registration) {
        const bindingDigest = request.client?.bindingDigest
        const additiveLease = relays.get(principal)?.lease
        const current = () => {
          if (bindingDigest === undefined) return rows.get(principal)
          const lease = authority.get(bindingDigest)
          return lease === additiveLease ? lease?.row : undefined
        }
        const row = current()
        if (bindingDigest !== undefined) {
          if (
            !additiveLease ||
            !row?.packageId ||
            !row.enabled ||
            row.phase !== 'ready' ||
            row.documentAdmission?.kind !== 'approved-additive' ||
            bindingDigest !== row.documentAdmission.bindingDigest ||
            request.client?.rowId !== row.rowId ||
            request.client.revision !== row.revision ||
            request.client.contentDigest !== row.contentDigest ||
            row.binding?.profileId !== principal.profileId ||
            row.moduleName !== request.owner ||
            !row.extIds?.includes(request.owner) ||
            !row.streams?.includes(request.name)
          )
            throw new Error('additive-ui-stream-refused')
          additiveLease.assertCurrent()
        } else if (row?.documentAdmission?.kind === 'approved-additive')
          throw new Error('additive-ui-stream-refused')
        const entry = runtime().streams.describe(request.owner, request.name)
        if (additiveLease && entry.integrity !== row?.revision) throw new Error('additive-ui-stream-refused')
        const controlService = registration.declaration.controlService
        const sessionScope = request.scope.kind === 'session' ? request.scope : undefined
        if (
          sessionScope &&
          (!request.input || typeof request.input !== 'object' || Array.isArray(request.input))
        )
          throw new Error('session-input-required')
        const sessionInput = request.input as ExtensionCallParams['input']
        const credential = (service: string) => ({
          kind: 'surface-service',
          source: 'client-web',
          subjectCredential: { kind: 'local' },
          grants: [{ extension: request.owner, name: service, range: '*' }],
        })
        const session = sessionScope ? host.kernel.get(sessionScope.sessionId) : undefined
        if (sessionScope) {
          const readService = registration.declaration.readService
          if (
            !session ||
            session.closingOrClosed ||
            sessionScope.laneId !== 'main' ||
            !readService ||
            !row?.services?.includes(readService)
          )
            throw new Error('session-stream-refused')
          const params = {
            sessionId: sessionScope.sessionId,
            extension: request.owner,
            service: readService,
            input: sessionInput,
          }
          if ((await host.inspectService(params, credential(readService))).kind !== 'query')
            throw new Error('read-service-required')
          additiveLease?.assertCurrent()
          if (additiveLease)
            await host.callService(
              params,
              credential(readService),
              additiveLease.signal,
              undefined,
              (service, source) => {
                if (
                  service.packageId !== row.packageId ||
                  service.integrity !== row.revision ||
                  source !== 'client-web'
                )
                  throw new Error('additive-ui-stream-refused')
                additiveLease.assertCurrent()
              },
            )
          else await host.callService(params, credential(readService))
        }
        additiveLease?.assertCurrent()
        const admitted =
          sessionScope && controlService
            ? await host.authorizeServiceControl(
                {
                  sessionId: sessionScope.sessionId,
                  extension: request.owner,
                  service: controlService,
                  input: sessionInput,
                },
                request.controlOperationId ?? '',
                credential(controlService),
              )
            : controlService
              ? await runtime().authorizeControl(
                  {
                    extension: request.owner,
                    service: controlService,
                    operationId: request.controlOperationId ?? '',
                  },
                  {
                    kind: 'surface-service',
                    source: 'client-web',
                    subjectCredential: { kind: 'local' },
                    grants: [{ extension: request.owner, name: controlService, range: '*' }],
                  },
                  additiveLease && row && bindingDigest
                    ? {
                        rowId: row.rowId,
                        bindingDigest,
                        guard: () => additiveLease.assertCurrent(),
                      }
                    : undefined,
                )
              : undefined
        if (
          admitted &&
          (jcs(admitted.actor) !== jcs(principal.actor) || admitted.source !== principal.source)
        )
          throw new Error('actor-mismatch')
        if (
          sessionScope &&
          admitted &&
          'integrity' in admitted &&
          (admitted.integrity !== entry.integrity || admitted.revision !== entry.revision)
        )
          throw new Error('backend-version-mismatch')
        return {
          current,
          backendActivationId: () => runtime().streams.describe(request.owner, request.name).activationId,
          ...(sessionScope ? { consumerLifetime: 'profile' as const } : {}),
          signal: additiveLease ? AbortSignal.any([entry.signal, additiveLease.signal]) : entry.signal,
          assertScope() {
            entry.assertCurrent()
            additiveLease?.assertCurrent()
            if (sessionScope) {
              if (host.kernel.get(sessionScope.sessionId) !== session || session?.closingOrClosed)
                throw new Error('session-closed')
            } else if (request.scope.kind !== 'profile') throw new Error('scope-refused')
          },
          ...(admitted ? { control: { grantId: admitted.grantId, expiresAt: admitted.expiresAt } } : {}),
        }
      },
    }),
  })
  const authenticate = async (request: IncomingMessage): Promise<StreamPrincipal | null> => {
    const value = request.headers['x-agnes-stream-proof']
    if (typeof value !== 'string' || value.length !== proof.length) return null
    const endpointProof = timingSafeEqual(Buffer.from(value), Buffer.from(proof))
    if (!endpointProof && (request.method !== 'POST' || !authority.hasRelayOffer(value))) return null
    const actor = await host.resolveActor({ kind: 'local' }, 'service')
    if (!validateActor(actor).ok) return null
    const principal: StreamPrincipal = {
      subject: actor.id,
      actor,
      source: 'client-web',
      connectionId: 'local-web',
      profileId: host.profile.name,
      signal: lifetime.signal,
    }
    if (!endpointProof) relays.set(principal, { proof: value })
    const attestation = request.headers['x-agnes-stream-row']
    if (typeof attestation === 'string') {
      const row = JSON.parse(Buffer.from(attestation, 'base64url').toString('utf8')) as ClientModuleRosterRow
      rows.set(principal, row)
    }
    return principal
  }
  const gateway = createPluginStreamGateway({ origin, broker, authenticate })
  const server = createServer((req, res) => {
    void gateway
      .handleHttp(req, res)
      .then((handled) => {
        if (!handled) res.writeHead(404).end()
      })
      .catch(() => res.writeHead(403).end())
  })
  server.on('upgrade', (req, socket, head) => {
    void gateway.handleUpgrade(req, socket, head).catch(() => socket.destroy())
  })
  server.on('error', () => {
    lifetime.abort()
    gateway.close()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  server.unref()
  const stopWatching = profile.streams.subscribeActivation(() => reconcileRegistrations(false))
  lifetime.signal.addEventListener('abort', stopWatching, { once: true })
  const close = () => {
    lifetime.abort()
    gateway.close()
    clearInterval(legacyTimer)
    server.closeAllConnections()
    server.close()
    endpoints.get(host)?.delete(origin)
  }
  const signal = profile.signal
  signal.addEventListener('abort', close, { once: true })
  if (signal.aborted) {
    close()
    throw new Error('streams-unavailable')
  }
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('stream-endpoint-unavailable')
  return { address: { host: '127.0.0.1', port: address.port, proof }, activeBindings: broker.activeBindings }
}
