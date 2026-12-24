import { types as utilTypes } from 'node:util'
import { SessionPrincipalOwnershipIndex } from '@agnes/daemon-foundation/storage/session-ownership'
import {
  type ArtifactReadAuthorityPort,
  createAuthenticatedArtifactReadHandler,
  createTrustedSessionArtifactReadHandler,
  MAX_ORIGINAL_IMAGE_BYTES,
  type TrustedSessionArtifactRead,
} from '@agnes/daemon-rpc/local/artifact-read'
import { PersistentArtifactReadAuthorityIndex } from '@agnes/daemon-rpc/local/artifact-read-authority'
import type {
  ArtifactReadRpcOptions,
  ArtifactReadScopeAuthority,
} from '@agnes/daemon-rpc/local/methods/artifacts'
import {
  ARTIFACT_RECLAIMED_FAILURE,
  createLocalArtifactReadStore,
  requestMediaOriginIsValid,
  type ScanRead,
} from '@agnes/host'
import { type EventEnvelope, sessionArtifactRoots } from '@agnes/protocol'
import {
  type ArtifactAuthorityProjectionWriter,
  createArtifactAuthorityProjection,
  type TrustedArtifactHistory,
  type TrustedArtifactOwnership,
} from './artifact-authority-projection.js'
import { artifactHistoryReader } from './session-reads.js'

// Store and trusted response ceilings. Public RPC and negotiated originals
// still apply their own narrower limits. A tool cannot change another reader's budget.
export const artifactReadLimits = Object.freeze({
  maxArtifactBytes: 100 * 1024 * 1024,
  maxResponseBytes: 4 * 1024 * 1024,
})

export type ProductionArtifactReadAuthority = Readonly<{
  /** Trusted durable session/lane/owner binding. Request data is never a writer capability. */
  authority: ArtifactReadAuthorityPort
  /** Authenticated session/lane membership resolver owned by daemon composition. */
  scope: ArtifactReadScopeAuthority
  limits: Readonly<{ maxArtifactBytes: number; maxResponseBytes: number }>
  operationTimeoutMs: number
  scopeTimeoutMs: number
  readTimeoutMs?: number
}>

export type ProductionArtifactAuthorityProjection = Readonly<{
  authority: ArtifactReadAuthorityPort
  writer: ArtifactAuthorityProjectionWriter
  ownership: TrustedArtifactOwnership
  limits: Readonly<{ maxArtifactBytes: number; maxResponseBytes: number }>
  operationTimeoutMs: number
  scopeTimeoutMs: number
  readTimeoutMs?: number
  history?: TrustedArtifactHistory
}>

export type DefaultProductionArtifactAuthorityProjection = Readonly<{
  /** Dedicated durable artifact authority index. */
  artifactAuthority: PersistentArtifactReadAuthorityIndex
  /** Durable active-session principal authority. Pending reservations are never owners. */
  sessionOwnership: SessionPrincipalOwnershipIndex
  limits: Readonly<{ maxArtifactBytes: number; maxResponseBytes: number }>
  operationTimeoutMs: number
  scopeTimeoutMs: number
  readTimeoutMs?: number
  history?: TrustedArtifactHistory
}>

function exactConfiguration(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, PropertyDescriptor> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    utilTypes.isProxy(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw new Error('invalid')
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const allowed = new Set([...required, ...optional])
  if (
    required.some(
      (key) => descriptors[key]?.enumerable !== true || !Object.hasOwn(descriptors[key] ?? {}, 'value'),
    ) ||
    Reflect.ownKeys(descriptors).some(
      (key) =>
        typeof key !== 'string' ||
        !allowed.has(key) ||
        descriptors[key]?.enumerable !== true ||
        !Object.hasOwn(descriptors[key] ?? {}, 'value'),
    )
  )
    throw new Error('invalid')
  return descriptors
}

/**
 * Default durable projection composition. This only wires already-created daemon-owned indexes;
 * it does not choose product limits, admit/start a driver, or infer ownership from request data.
 */
export function composeDefaultProductionProjectedArtifactRead(
  dataDir: string,
  input: DefaultProductionArtifactAuthorityProjection,
): ReturnType<typeof composeProductionProjectedArtifactRead> {
  try {
    const descriptors = exactConfiguration(
      input,
      ['artifactAuthority', 'sessionOwnership', 'limits', 'operationTimeoutMs', 'scopeTimeoutMs'],
      ['readTimeoutMs', 'history'],
    )
    const artifactAuthority = descriptors.artifactAuthority?.value
    const sessionOwnership = descriptors.sessionOwnership?.value
    if (
      utilTypes.isProxy(artifactAuthority) ||
      Object.getPrototypeOf(artifactAuthority) !== PersistentArtifactReadAuthorityIndex.prototype ||
      utilTypes.isProxy(sessionOwnership) ||
      Object.getPrototypeOf(sessionOwnership) !== SessionPrincipalOwnershipIndex.prototype
    )
      throw new Error('invalid')

    const resolveOwner = SessionPrincipalOwnershipIndex.prototype.resolve
    const ownership: TrustedArtifactOwnership = Object.freeze({
      async resolve(sessionId: string, signal: AbortSignal): Promise<unknown> {
        if (signal.aborted) throw new Error('session ownership unavailable')
        const active = Reflect.apply(resolveOwner, sessionOwnership, [sessionId]) as unknown
        if (signal.aborted) throw new Error('session ownership unavailable')
        return active
      },
    })
    const append = PersistentArtifactReadAuthorityIndex.prototype.append
    const revoke = PersistentArtifactReadAuthorityIndex.prototype.revoke
    const resolveArtifact = PersistentArtifactReadAuthorityIndex.prototype.resolve
    const authority: ArtifactReadAuthorityPort = Object.freeze({
      async resolve(sessionId: string, laneId: string, sha256: string, signal: AbortSignal, mime?: string) {
        if (signal.aborted) throw new Error('artifact read authority lookup unavailable')
        const binding = Reflect.apply(resolveArtifact, artifactAuthority, [sessionId, laneId, sha256, mime])
        if (signal.aborted) throw new Error('artifact read authority lookup unavailable')
        if (!binding || !(await composed.projection.matchesDelivery(binding, signal))) return undefined
        return Object.freeze({
          sessionId: binding.sessionId,
          laneId: binding.laneId,
          ownerId: binding.ownerId,
          artifact: binding.artifact,
        })
      },
    })
    const writer: ArtifactAuthorityProjectionWriter = Object.freeze({
      append: (authority, binding) => Reflect.apply(append, artifactAuthority, [authority, binding]),
      revoke: (authority, binding) => Reflect.apply(revoke, artifactAuthority, [authority, binding]),
    })
    const composed = composeProductionProjectedArtifactRead(dataDir, {
      authority,
      writer,
      ownership,
      limits: descriptors.limits?.value as ProductionArtifactAuthorityProjection['limits'],
      operationTimeoutMs: descriptors.operationTimeoutMs?.value as number,
      scopeTimeoutMs: descriptors.scopeTimeoutMs?.value as number,
      ...(descriptors.history === undefined
        ? {}
        : { history: descriptors.history.value as TrustedArtifactHistory }),
      ...(descriptors.readTimeoutMs === undefined
        ? {}
        : { readTimeoutMs: descriptors.readTimeoutMs.value as number }),
    })
    return composed
  } catch {
    throw new TypeError('default production artifact projection configuration is invalid')
  }
}

/** Complete projected production variant: one explicit authority set owns writer, scope and read. */
export function composeProductionProjectedArtifactRead(
  dataDir: string,
  input: ProductionArtifactAuthorityProjection,
): Readonly<{
  rpc: ArtifactReadRpcOptions
  projection: ReturnType<typeof createArtifactAuthorityProjection>
  workerRead: TrustedSessionArtifactRead
}> {
  try {
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      utilTypes.isProxy(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))
    )
      throw new Error('invalid')
    const descriptors = Object.getOwnPropertyDescriptors(input)
    const required = ['authority', 'writer', 'ownership', 'limits', 'operationTimeoutMs', 'scopeTimeoutMs']
    const allowed = new Set([...required, 'readTimeoutMs', 'history'])
    if (
      required.some(
        (key) => descriptors[key]?.enumerable !== true || !Object.hasOwn(descriptors[key] ?? {}, 'value'),
      ) ||
      Reflect.ownKeys(descriptors).some(
        (key) =>
          typeof key !== 'string' ||
          !allowed.has(key) ||
          descriptors[key]?.enumerable !== true ||
          !Object.hasOwn(descriptors[key] ?? {}, 'value'),
      )
    )
      throw new Error('invalid')
    const limitsValue = descriptors.limits?.value as unknown
    if (
      !limitsValue ||
      typeof limitsValue !== 'object' ||
      Array.isArray(limitsValue) ||
      utilTypes.isProxy(limitsValue) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(limitsValue))
    )
      throw new Error('invalid')
    const limitDescriptors = Object.getOwnPropertyDescriptors(limitsValue)
    if (
      Reflect.ownKeys(limitDescriptors).length !== 2 ||
      !['maxArtifactBytes', 'maxResponseBytes'].every(
        (key) =>
          limitDescriptors[key]?.enumerable === true && Object.hasOwn(limitDescriptors[key] ?? {}, 'value'),
      )
    )
      throw new Error('invalid')
    const limits = Object.freeze({
      maxArtifactBytes: limitDescriptors.maxArtifactBytes?.value as number,
      maxResponseBytes: limitDescriptors.maxResponseBytes?.value as number,
    })
    const artifacts = createLocalArtifactReadStore({ dataDir, maxArtifactBytes: limits.maxArtifactBytes })
    const projection = createArtifactAuthorityProjection({
      writer: descriptors.writer?.value as ArtifactAuthorityProjectionWriter,
      ownership: descriptors.ownership?.value as TrustedArtifactOwnership,
      inspector: Object.freeze({
        inspect: artifacts.inspect.bind(artifacts),
        verifyCapture: artifacts.verifyCapture.bind(artifacts),
      }),
      ...(descriptors.history === undefined
        ? {}
        : { history: descriptors.history.value as TrustedArtifactHistory }),
    })
    const legacy: ProductionArtifactReadAuthority = Object.freeze({
      authority: descriptors.authority?.value as ArtifactReadAuthorityPort,
      scope: projection.scope,
      limits,
      operationTimeoutMs: descriptors.operationTimeoutMs?.value as number,
      scopeTimeoutMs: descriptors.scopeTimeoutMs?.value as number,
      ...(descriptors.readTimeoutMs === undefined
        ? {}
        : { readTimeoutMs: descriptors.readTimeoutMs.value as number }),
    })
    const workerRead = createTrustedSessionArtifactReadHandler(
      {
        authority: legacy.authority,
        artifacts: Object.freeze({ get: artifacts.get, readRange: artifacts.readRange }),
        limits,
        operationTimeoutMs: legacy.operationTimeoutMs,
      },
      artifacts.status,
    )
    return Object.freeze({
      rpc: composeProductionArtifactReadWithStore(dataDir, legacy, projection.scope, artifacts),
      projection,
      workerRead,
    })
  } catch {
    throw new TypeError('production artifact projection configuration is invalid')
  }
}

/**
 * Fit the real Base artifact directory to the authenticated RPC only when both trusted authorities
 * are explicitly present. Callers that omit this input leave the method unregistered.
 */
export function composeProductionArtifactRead(
  dataDir: string,
  input: ProductionArtifactReadAuthority,
): ArtifactReadRpcOptions {
  return composeProductionArtifactReadWithStore(dataDir, input)
}

function composeProductionArtifactReadWithStore(
  dataDir: string,
  input: ProductionArtifactReadAuthority,
  scopeOverride?: ArtifactReadScopeAuthority,
  artifactStore?: ReturnType<typeof createLocalArtifactReadStore>,
): ArtifactReadRpcOptions {
  try {
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      utilTypes.isProxy(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))
    )
      throw new Error('invalid')
    const descriptors = Object.getOwnPropertyDescriptors(input)
    const allowed = new Set([
      'authority',
      'scope',
      'limits',
      'operationTimeoutMs',
      'scopeTimeoutMs',
      'readTimeoutMs',
    ])
    if (
      !['authority', 'scope', 'limits', 'operationTimeoutMs', 'scopeTimeoutMs'].every(
        (key) => descriptors[key]?.enumerable === true && Object.hasOwn(descriptors[key] ?? {}, 'value'),
      ) ||
      Reflect.ownKeys(descriptors).some(
        (key) =>
          typeof key !== 'string' ||
          !allowed.has(key) ||
          descriptors[key]?.enumerable !== true ||
          !Object.hasOwn(descriptors[key] ?? {}, 'value'),
      )
    )
      throw new Error('invalid')
    const authority = descriptors.authority?.value as ArtifactReadAuthorityPort
    const scopeValue = descriptors.scope?.value as unknown
    const limitsValue = descriptors.limits?.value as unknown
    const operationTimeoutMs = descriptors.operationTimeoutMs?.value as number
    const scopeTimeoutMs = descriptors.scopeTimeoutMs?.value as number
    const readTimeoutMs = descriptors.readTimeoutMs?.value as number | undefined
    if (
      !scopeValue ||
      typeof scopeValue !== 'object' ||
      Array.isArray(scopeValue) ||
      utilTypes.isProxy(scopeValue) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(scopeValue)) ||
      !limitsValue ||
      typeof limitsValue !== 'object' ||
      Array.isArray(limitsValue) ||
      utilTypes.isProxy(limitsValue) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(limitsValue))
    )
      throw new Error('invalid')
    const scopeDescriptors = Object.getOwnPropertyDescriptors(scopeValue)
    const limitDescriptors = Object.getOwnPropertyDescriptors(limitsValue)
    if (
      Reflect.ownKeys(scopeDescriptors).length !== 1 ||
      scopeDescriptors.resolve?.enumerable !== true ||
      !Object.hasOwn(scopeDescriptors.resolve ?? {}, 'value') ||
      typeof scopeDescriptors.resolve?.value !== 'function' ||
      utilTypes.isProxy(scopeDescriptors.resolve.value) ||
      Reflect.ownKeys(limitDescriptors).length !== 2 ||
      !['maxArtifactBytes', 'maxResponseBytes'].every(
        (key) =>
          limitDescriptors[key]?.enumerable === true && Object.hasOwn(limitDescriptors[key] ?? {}, 'value'),
      )
    )
      throw new Error('invalid')
    const scope =
      scopeOverride ??
      (Object.freeze({ resolve: scopeDescriptors.resolve.value }) as ArtifactReadScopeAuthority)
    const limits = Object.freeze({
      maxArtifactBytes: limitDescriptors.maxArtifactBytes?.value as number,
      maxResponseBytes: limitDescriptors.maxResponseBytes?.value as number,
    })
    const artifacts =
      artifactStore ?? createLocalArtifactReadStore({ dataDir, maxArtifactBytes: limits.maxArtifactBytes })
    const read = createAuthenticatedArtifactReadHandler({
      authority,
      artifacts: Object.freeze({ get: artifacts.get, readRange: artifacts.readRange }),
      limits,
      operationTimeoutMs,
    })
    return Object.freeze({
      read,
      scope,
      scopeTimeoutMs,
      ...(readTimeoutMs === undefined ? {} : { readTimeoutMs }),
    })
  } catch {
    throw new TypeError('production artifact read configuration is invalid')
  }
}

/** Only the trusted reader can attest reclamation or a negotiated original's size limit. */
export function artifactMediaReadReply(
  result: Awaited<ReturnType<TrustedSessionArtifactRead>>,
  sha256: string,
): Readonly<Record<string, unknown>> | undefined {
  if (result && 'tooLarge' in result) return Object.freeze({ sha256, tooLarge: true })
  if (result && 'reclaimed' in result) return Object.freeze({ sha256, reclaimed: true })
  if (!result || (result.artifact.mime !== 'image/png' && result.artifact.mime !== 'image/jpeg'))
    return undefined
  return Object.freeze({
    sha256: result.artifact.sha256,
    size: result.artifact.size,
    mime: result.artifact.mime,
    data: Buffer.from(result.body.buffer, result.body.byteOffset, result.body.byteLength).toString('base64'),
  })
}

/** Check the exact result row in addition to the session-wide projection. */
export async function mediaEventLink(
  scan: ScanRead<EventEnvelope>,
  lane: string,
  nodeSeq: number,
  sha256: string,
  child: boolean,
) {
  const [event] = await scan({ fromSeq: nodeSeq, toSeq: nodeSeq, order: 'asc', limit: 1 })
  if (
    !event ||
    event.seq !== nodeSeq ||
    event.type !== 'tool/result' ||
    (event.lane ?? 'main') !== lane ||
    (child && !requestMediaOriginIsValid(event))
  )
    return undefined
  const data = event.data as { content?: unknown; isError?: unknown } | null
  if (!Array.isArray(data?.content) || (child && data.isError !== false)) return undefined
  for (const value of data.content) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const block = value as Record<string, unknown>
    if (block.type !== 'resource_link' || block.uri !== `artifact://${sha256}`) continue
    if (!child || block.mimeType === 'image/png' || block.mimeType === 'image/jpeg') return block
  }
  return undefined
}

/**
 * Authorize and read one image artifact referenced by a child session's own durable tool/result.
 * Child sessions inherit ownership from their active root session rather than having independent
 * entries in `sessionOwnership` or the top-level worker tail projection.
 */
export async function readChildSessionArtifactMedia(input: {
  dataDir: string
  maxArtifactBytes: number
  maxBytes?: number
  sessionKey: string
  rootKey: string
  lane: string
  nodeSeq: number
  sha256: string
  signal: AbortSignal
  sessionFactRead: (sessionId: string) => ScanRead<EventEnvelope>
  stillAuthorized: () => boolean
}): Promise<Readonly<Record<string, unknown>> | undefined> {
  if (
    !input.rootKey ||
    !input.sessionKey.startsWith(`${input.rootKey}/`) ||
    !input.stillAuthorized() ||
    input.signal.aborted ||
    !/^[a-f0-9]{64}$/u.test(input.sha256)
  )
    return undefined
  try {
    const link = await mediaEventLink(
      input.sessionFactRead(input.sessionKey),
      input.lane,
      input.nodeSeq,
      input.sha256,
      true,
    )
    const mime = link?.mimeType
    if ((mime !== 'image/png' && mime !== 'image/jpeg') || !input.stillAuthorized() || input.signal.aborted)
      return undefined
    // The link locates the image. Only this lane's independent storage delivery can authorize it.
    const history = await artifactHistoryReader(input.sessionFactRead).read(
      input.sessionKey,
      input.lane,
      input.signal,
    )
    const delivery = history
      .flatMap((value) => {
        const row = value as EventEnvelope
        return row.type === 'x/core/artifact.registered' ? (sessionArtifactRoots(row) ?? []) : []
      })
      .find((r) => r.sha256 === input.sha256 && r.mime === mime)
    if (delivery?.size === undefined || !input.stillAuthorized() || input.signal.aborted) return undefined
    const artifacts = createLocalArtifactReadStore({
      dataDir: input.dataDir,
      maxArtifactBytes: input.maxArtifactBytes,
    })
    try {
      const sha256 = input.sha256
      const ref = await artifacts.stat({ sha256, mime }, input.signal)
      if (
        !input.stillAuthorized() ||
        input.signal.aborted ||
        ref.sha256 !== sha256 ||
        ref.mime !== mime ||
        ref.size !== delivery.size ||
        !Number.isSafeInteger(ref.size) ||
        ref.size < 1
      )
        return undefined
      if (input.maxBytes !== undefined && (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 0))
        return undefined
      if (input.maxBytes !== undefined && ref.size > Math.min(input.maxBytes, MAX_ORIGINAL_IMAGE_BYTES)) {
        const status = await artifacts.status(ref, input.signal)
        if (!input.stillAuthorized() || input.signal.aborted) return undefined
        if (status === 'reclaimed') return Object.freeze({ sha256, reclaimed: true })
        return status === 'available' ? Object.freeze({ sha256, tooLarge: true }) : undefined
      }
      const bytes = await artifacts.get(ref, input.signal)
      if (input.signal.aborted || !input.stillAuthorized()) return undefined
      return Object.freeze({
        sha256: ref.sha256,
        size: ref.size,
        mime: ref.mime,
        data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
      })
    } catch (error) {
      if (error === ARTIFACT_RECLAIMED_FAILURE && !input.signal.aborted && input.stillAuthorized())
        return Object.freeze({ sha256: input.sha256, reclaimed: true })
      return undefined
    }
  } catch {
    return undefined
  }
}
