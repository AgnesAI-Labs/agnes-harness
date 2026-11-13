import { telemetryAddresses } from './telemetry-address.js'
import { telemetryExchange } from './telemetry-network-io.js'

export type TelemetryChannel = 'usage' | 'trajectory'
export type TelemetryDestination = Readonly<{
  id: string
  /** Canonical HTTPS origin only; trusted distribution/operator configuration. */
  origin: string
  channels: readonly TelemetryChannel[]
  secretRef: string
}>
export type TelemetryAdmission = Readonly<{
  destinationId: string
  channel: TelemetryChannel
  admissionId: string
}>
export type TelemetryPost = TelemetryAdmission &
  Readonly<{ body: Uint8Array; manifest: Uint8Array; signal?: AbortSignal }>
export type TelemetryFailureCode =
  | 'E_TELEMETRY_DESTINATION'
  | 'E_TELEMETRY_REQUEST'
  | 'E_TELEMETRY_SECRET'
  | 'E_TELEMETRY_DNS'
  | 'E_TELEMETRY_ADDRESS'
  | 'E_TELEMETRY_TLS'
  | 'E_TELEMETRY_PEER'
  | 'E_TELEMETRY_NETWORK'
  | 'E_TELEMETRY_REDIRECT'
  | 'E_TELEMETRY_RESPONSE'
  | 'E_TELEMETRY_ADMISSION'
  | 'E_TELEMETRY_ABORTED'
  | 'E_TELEMETRY_TIMEOUT'
  | 'E_TELEMETRY_CLOSED'
export type TelemetryResult =
  | Readonly<{ kind: 'failure'; code: TelemetryFailureCode }>
  /** HTTP response only: neither 2xx nor ack bytes establish durable acceptance. */
  | Readonly<{ kind: 'response'; status: number; retryAfterMs?: number; ack: Uint8Array }>
export type TelemetryNetworkOptions = Readonly<{
  destinations: readonly TelemetryDestination[]
  resolveSecret: (secretRef: string, signal: AbortSignal) => Promise<string | undefined>
  /** Synchronous trusted owner check; admissionId alone carries no authority. */
  beforeSend: (admission: TelemetryAdmission) => boolean
  signal?: AbortSignal
}>
const failure = (code: TelemetryFailureCode): TelemetryResult => ({ kind: 'failure', code })
const keys = (value: object, allowed: string[]) => Object.keys(value).every((key) => allowed.includes(key))
const id = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)

function destinations(options: TelemetryNetworkOptions): Map<string, TelemetryDestination> {
  try {
    if (
      !options ||
      !keys(options, ['destinations', 'resolveSecret', 'beforeSend', 'signal']) ||
      !Array.isArray(options.destinations) ||
      options.destinations.length > 64 ||
      typeof options.resolveSecret !== 'function' ||
      (options.signal !== undefined && !(options.signal instanceof AbortSignal))
    )
      throw 0
    const result = new Map<string, TelemetryDestination>()
    for (const route of options.destinations) {
      const url = new URL(route.origin)
      if (
        !keys(route, ['id', 'origin', 'channels', 'secretRef']) ||
        !id(route.id) ||
        result.has(route.id) ||
        url.protocol !== 'https:' ||
        url.origin !== route.origin ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !url.hostname ||
        !Array.isArray(route.channels) ||
        route.channels.length === 0 ||
        route.channels.length > 2 ||
        new Set(route.channels).size !== route.channels.length ||
        route.channels.some((channel: unknown) => channel !== 'usage' && channel !== 'trajectory') ||
        typeof route.secretRef !== 'string' ||
        !route.secretRef ||
        route.secretRef.length > 256 ||
        [...route.secretRef].some(
          (character) => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127,
        )
      )
        throw 0
      result.set(route.id, Object.freeze({ ...route, channels: Object.freeze([...route.channels]) }))
    }
    return result
  } catch {
    throw new TypeError('E_TELEMETRY_CONFIG')
  }
}

/** Fence a trusted secret port that ignores abort; its underlying work still requires cooperation. */
async function secretValue(options: TelemetryNetworkOptions, ref: string, signal: AbortSignal) {
  let cancel: () => void = () => undefined
  const aborted = new Promise<undefined>((resolve) => {
    cancel = () => resolve(undefined)
  })
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (signal.aborted) return undefined
    return await Promise.race([
      Promise.resolve().then(() => (signal.aborted ? undefined : options.resolveSecret(ref, signal))),
      aborted,
    ])
  } catch {
    return undefined
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

function snapshot(input: TelemetryPost) {
  if (
    !input ||
    !keys(input, ['destinationId', 'channel', 'admissionId', 'body', 'manifest', 'signal']) ||
    !id(input.destinationId) ||
    !id(input.admissionId) ||
    (input.signal !== undefined && !(input.signal instanceof AbortSignal)) ||
    (input.channel !== 'usage' && input.channel !== 'trajectory') ||
    !(input.body instanceof Uint8Array) ||
    !(input.manifest instanceof Uint8Array) ||
    input.body.byteLength > 256 * 1024 ||
    input.manifest.byteLength > 16 * 1024 ||
    input.body.buffer instanceof SharedArrayBuffer ||
    input.manifest.buffer instanceof SharedArrayBuffer
  )
    return undefined
  return { ...input, body: Buffer.from(input.body), manifest: Buffer.from(input.manifest) }
}

/** Local backend primitive. Constructing it is privileged composition, never a client operation. */
export function createTelemetryNetwork(options: TelemetryNetworkOptions) {
  const routes = destinations(options)
  const lifetime = options.signal
  const trusted = { resolveSecret: options.resolveSecret, beforeSend: options.beforeSend }
  const active = new Map<AbortController, Promise<TelemetryResult>>()
  let closed = false
  const close = async (): Promise<void> => {
    closed = true
    lifetime?.removeEventListener('abort', lifetimeAbort)
    for (const controller of active.keys()) controller.abort('E_TELEMETRY_CLOSED')
    await Promise.allSettled([...active.values()])
  }
  const lifetimeAbort = () => {
    void close()
  }
  if (lifetime?.aborted) closed = true
  else lifetime?.addEventListener('abort', lifetimeAbort, { once: true })

  const run = async (
    input: NonNullable<ReturnType<typeof snapshot>>,
    route: TelemetryDestination,
    controller: AbortController,
  ): Promise<TelemetryResult> => {
    const signal = controller.signal
    const secret = await secretValue({ ...trusted, destinations: [] }, route.secretRef, signal)
    if (signal.aborted) return failure(signal.reason as TelemetryFailureCode)
    if (typeof secret !== 'string' || !/^[A-Za-z0-9\-._~+/]+=*$/.test(secret) || secret.length > 8192)
      return failure('E_TELEMETRY_SECRET')
    let addresses: Awaited<ReturnType<typeof telemetryAddresses>>
    try {
      addresses = await telemetryAddresses(new URL(route.origin).hostname.replace(/^\[|\]$/g, ''), signal)
    } catch (error) {
      if (signal.aborted) return failure(signal.reason as TelemetryFailureCode)
      return failure(
        (error as Error).message === 'E_TELEMETRY_ADDRESS' ? 'E_TELEMETRY_ADDRESS' : 'E_TELEMETRY_DNS',
      )
    }
    if (signal.aborted) return failure(signal.reason as TelemetryFailureCode)
    const pin = addresses[0]
    if (!pin) return failure('E_TELEMETRY_DNS')
    return telemetryExchange({
      origin: route.origin,
      input,
      pin,
      secret,
      signal,
      beforeSend: trusted.beforeSend,
    })
  }
  const post = (value: TelemetryPost): Promise<TelemetryResult> => {
    if (closed) return Promise.resolve(failure('E_TELEMETRY_CLOSED'))
    let input: ReturnType<typeof snapshot>
    try {
      input = snapshot(value)
    } catch {
      return Promise.resolve(failure('E_TELEMETRY_REQUEST'))
    }
    if (!input) return Promise.resolve(failure('E_TELEMETRY_REQUEST'))
    const route = routes.get(input.destinationId)
    if (!route?.channels.includes(input.channel)) return Promise.resolve(failure('E_TELEMETRY_DESTINATION'))
    const controller = new AbortController()
    const abort = () => controller.abort('E_TELEMETRY_ABORTED')
    input.signal?.addEventListener('abort', abort, { once: true })
    if (input.signal?.aborted) abort()
    const deadline = setTimeout(() => controller.abort('E_TELEMETRY_TIMEOUT'), 30_000)
    deadline.unref()
    const work = run(input, route, controller)
      .catch(() => failure('E_TELEMETRY_NETWORK'))
      .finally(() => {
        clearTimeout(deadline)
        input.signal?.removeEventListener('abort', abort)
        active.delete(controller)
      })
    active.set(controller, work)
    return work
  }
  return { post, close }
}
