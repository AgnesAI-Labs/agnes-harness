import { randomBytes } from 'node:crypto'
import type {
  ChannelAdapterLog,
  ChannelAuthFlow,
  ChannelAuthStep,
  ChannelProvider,
  Logger,
} from '@agnes/extension-api'
import { redactSecrets } from '@agnes/extension-api'
import type {
  AppServerMethods,
  ChannelAuthAccountMeta,
  ChannelAuthStepResult,
  ChannelManifest,
  JsonValue,
  PluginCapabilities,
} from '@agnes/protocol'
import { inspectJsonData, rpcError } from '@agnes/protocol'

export const CHANNEL_AUTH_MAX_CONCURRENT = 8
export const CHANNEL_AUTH_TTL_MS = 300_000
const DEFAULT_STEP_TIMEOUT_MS = 30_000
const MAX_QR_PAYLOAD_CHARS = 2048
const MAX_URL_CHARS = 2048
const MAX_TEXT_CHARS = 512
const MAX_SECRET_CHARS = 65_536
const SECRET_WILDCARD = /^secret:\/\/([a-z0-9][a-z0-9-]{0,63})\/\*$/
const SECRET_REF = /^secret:\/\/[a-z0-9-]+\/[a-z0-9._-]+$/
const SAFE_SLUG = /^[a-z0-9][a-z0-9._-]{0,127}$/
const SAFE_FAILED_CODE = /^[a-z0-9-]{1,48}$/
const CONTROL_CHARS = /\p{Cc}/u
const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}T/

export type ChannelAuthProviderEntry = Readonly<{
  extension: string
  packageId: string
  manifest: ChannelManifest
  capabilities?: PluginCapabilities | undefined
  assertCurrent(): void
  startAuth?: ChannelProvider['startAuth'] | undefined
}>

export type ChannelAuthControl = Readonly<{
  start(params: AppServerMethods['_agnes/v1/channels.auth.start']['params']): Promise<ChannelAuthStepResult>
  poll(params: AppServerMethods['_agnes/v1/channels.auth.poll']['params']): Promise<ChannelAuthStepResult>
  submitCode(
    params: AppServerMethods['_agnes/v1/channels.auth.submitCode']['params'],
  ): Promise<ChannelAuthStepResult>
  cancel(
    params: AppServerMethods['_agnes/v1/channels.auth.cancel']['params'],
  ): Promise<AppServerMethods['_agnes/v1/channels.auth.cancel']['result']>
}>

export type ChannelAuthManager = ChannelAuthControl &
  Readonly<{
    cancelExtension(extension: string): Promise<void>
    close(): Promise<void>
  }>

export type ChannelAuthManagerDeps = Readonly<{
  providers: ReadonlyMap<string, () => ChannelAuthProviderEntry>
  writeSecret?: ((ref: string, value: string) => Promise<void>) | undefined
  removeSecret?: ((ref: string) => Promise<void>) | undefined
  log?: Logger | undefined
  maxConcurrent?: number | undefined
  ttlMs?: number | undefined
  stepTimeoutMs?: number | undefined
}>

type AuthAttempt = {
  attemptId: string
  extension: string
  manifest: ChannelManifest
  capabilities: PluginCapabilities | undefined
  assertCurrent: () => void
  flow: ChannelAuthFlow
  abort: AbortController
  timer: ReturnType<typeof setTimeout>
  busy: boolean
  closed: boolean
  lastVerifyBounds?: { minLength: number; maxLength: number }
}

type SecretWriterDeps = Pick<ChannelAuthManagerDeps, 'writeSecret' | 'removeSecret'>

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasControl(value: string): boolean {
  return CONTROL_CHARS.test(value)
}

function validIsoDateTime(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 64 &&
    !hasControl(value) &&
    ISO_DATE_PREFIX.test(value) &&
    Number.isFinite(Date.parse(value))
  )
}

function requireBoundedText(value: unknown, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max || hasControl(value))
    throw rpcError('INVALID_PARAMS')
  return value
}

function optionalBoundedText(value: unknown, max = MAX_TEXT_CHARS): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > max || hasControl(value)) throw rpcError('INVALID_PARAMS')
  return value
}

function isRpcError(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.code === 'number' &&
    typeof value.message === 'string' &&
    isPlainObject(value.data) &&
    typeof value.data.code === 'string'
  )
}

function grantMatchesRef(grants: readonly string[], ref: string): boolean {
  return grants.some(
    (grant) => grant === ref || (SECRET_WILDCARD.test(grant) && ref.startsWith(grant.slice(0, -1))),
  )
}

function resolveAuthorizedSecretNamespace(
  manifestId: string,
  grants: readonly string[] | undefined,
): string | undefined {
  if (!grants?.length) return undefined
  const namespaces: string[] = []
  for (const grant of grants) {
    const match = SECRET_WILDCARD.exec(grant)
    if (match?.[1]) namespaces.push(match[1])
  }
  if (namespaces.length === 0) return undefined
  if (namespaces.includes(manifestId)) return manifestId
  const nonGeneric = namespaces.find((ns) => ns !== 'generic')
  return nonGeneric ?? namespaces[0]
}

function validateVerificationUrl(raw: unknown, allowedHosts: readonly string[] | undefined): string {
  if (typeof raw !== 'string' || raw.length < 8 || raw.length > MAX_URL_CHARS || hasControl(raw))
    throw rpcError('INVALID_PARAMS')
  if (raw !== raw.trim()) throw rpcError('INVALID_PARAMS')
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw rpcError('INVALID_PARAMS')
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw rpcError('INVALID_PARAMS')
  const host = parsed.hostname.toLowerCase()
  const port = parsed.port || '443'
  const allowed = (allowedHosts ?? []).some((entry) => {
    const normalized = entry.toLowerCase()
    return normalized === host || normalized === `${host}:${port}`
  })
  if (!allowed) throw rpcError('CAPABILITY_DENIED')
  return parsed.href
}

function parseAccountMeta(raw: unknown): ChannelAuthAccountMeta | undefined {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) throw rpcError('INVALID_PARAMS')
  for (const key of Object.keys(raw)) {
    if (key !== 'accountId' && key !== 'displayName') throw rpcError('INVALID_PARAMS')
  }
  const accountId = raw.accountId !== undefined ? requireBoundedText(raw.accountId, 1, 256) : undefined
  const displayName = raw.displayName !== undefined ? requireBoundedText(raw.displayName, 1, 128) : undefined
  return {
    ...(accountId !== undefined ? { accountId } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
  }
}

function makeCredentialSlug(providerId: string, nonce: string, key: string): string {
  const keySlug =
    key
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/\.{2,}/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'cred'
  const slug = `ch-${providerId}-${nonce}-${keySlug}`.slice(0, 128)
  if (!SAFE_SLUG.test(slug) || slug.includes('..')) throw rpcError('CAPABILITY_DENIED')
  return slug
}

function createAuthLog(log: Logger | undefined, extension: string, provider: string): ChannelAdapterLog {
  const forward = (level: 'info' | 'warn' | 'error') => (message: string) => {
    if (!log) return
    const safe = redactSecrets(String(message)).slice(0, 256)
    log[level](safe, { extension, provider, source: 'channel-auth' })
  }
  return { info: forward('info'), warn: forward('warn'), error: forward('error') }
}

function buildStepSignal(parent: AbortSignal, timeoutMs: number): { signal: AbortSignal; dispose(): void } {
  const timerAbort = new AbortController()
  const timer = setTimeout(() => timerAbort.abort('step-timeout'), timeoutMs)
  timer.unref?.()
  return {
    signal: AbortSignal.any([parent, timerAbort.signal]),
    dispose: () => clearTimeout(timer),
  }
}

async function persistCompletedStep(
  attempt: AuthAttempt,
  step: Extract<ChannelAuthStep, { state: 'completed' }>,
  secrets: SecretWriterDeps,
  closeAttempt: (attempt: AuthAttempt, reason: string) => Promise<void>,
): Promise<ChannelAuthStepResult> {
  if (!isPlainObject(step.credentials)) throw rpcError('INVALID_PARAMS')
  const declaredKeys = new Set(attempt.manifest.auth?.credentialKeys ?? [])
  if (declaredKeys.size === 0) throw rpcError('CAPABILITY_DENIED')
  const entries = Object.entries(step.credentials)
  try {
    if (entries.length === 0 || entries.length > 32) throw rpcError('INVALID_PARAMS')
    for (const [key] of entries) {
      if (!declaredKeys.has(key)) throw rpcError('CAPABILITY_DENIED')
    }
    for (const requiredKey of attempt.manifest.credentials.required) {
      if (declaredKeys.has(requiredKey) && !Object.hasOwn(step.credentials, requiredKey))
        throw rpcError('INVALID_PARAMS')
    }
    for (const [, rawValue] of entries) {
      if (
        typeof rawValue !== 'string' ||
        rawValue.length === 0 ||
        rawValue.length > MAX_SECRET_CHARS ||
        hasControl(rawValue)
      )
        throw rpcError('INVALID_PARAMS')
    }
    const grants = attempt.capabilities?.secrets ?? []
    const namespace = resolveAuthorizedSecretNamespace(attempt.manifest.id, grants)
    if (!namespace || !secrets.writeSecret) throw rpcError('CAPABILITY_DENIED')
    const accountMeta = parseAccountMeta(step.accountMeta)
    const nonce = randomBytes(8).toString('hex')
    const planned = entries.map(([key, value]) => {
      const slug = makeCredentialSlug(attempt.manifest.id, nonce, key)
      const ref = `secret://${namespace}/${slug}`
      if (!SECRET_REF.test(ref) || !grantMatchesRef(grants, ref)) throw rpcError('CAPABILITY_DENIED')
      return { key, ref, value }
    })
    attempt.assertCurrent()
    if (attempt.closed || attempt.abort.signal.aborted) throw rpcError('CAPABILITY_DENIED')
    const written: string[] = []
    try {
      for (const item of planned) {
        await secrets.writeSecret(item.ref, item.value)
        written.push(item.ref)
      }
    } catch {
      for (const ref of written) {
        try {
          await secrets.removeSecret?.(ref)
        } catch {
          // Best-effort rollback of partial credential writes.
        }
      }
      throw rpcError('INTERNAL_ERROR')
    }
    const credentialRefs: Record<string, string> = {}
    for (const item of planned) credentialRefs[item.key] = item.ref
    await closeAttempt(attempt, 'completed')
    return {
      attemptId: attempt.attemptId,
      state: 'completed',
      credentialRefs,
      ...(accountMeta ? { accountMeta } : {}),
    }
  } finally {
    try {
      for (const key of Object.keys(step.credentials)) delete step.credentials[key]
    } catch {
      // Ignore frozen objects.
    }
  }
}

async function validateAndProcessStep(
  attempt: AuthAttempt,
  rawStep: unknown,
  secrets: SecretWriterDeps,
  closeAttempt: (attempt: AuthAttempt, reason: string) => Promise<void>,
): Promise<ChannelAuthStepResult> {
  if (!isPlainObject(rawStep) || typeof rawStep.state !== 'string') throw rpcError('INVALID_PARAMS')
  const step = rawStep as ChannelAuthStep
  delete attempt.lastVerifyBounds
  switch (step.state) {
    case 'qr': {
      const qrPayload = requireBoundedText(step.qrPayload, 1, MAX_QR_PAYLOAD_CHARS)
      if (!validIsoDateTime(step.expiresAt)) throw rpcError('INVALID_PARAMS')
      const hint = optionalBoundedText(step.hint)
      return {
        attemptId: attempt.attemptId,
        state: 'qr',
        qrPayload,
        expiresAt: step.expiresAt,
        ...(hint !== undefined ? { hint } : {}),
      }
    }
    case 'device-code': {
      const userCode = requireBoundedText(step.userCode, 1, 64)
      const verificationUrl = validateVerificationUrl(step.verificationUrl, attempt.capabilities?.network)
      if (!validIsoDateTime(step.expiresAt)) throw rpcError('INVALID_PARAMS')
      const hint = optionalBoundedText(step.hint)
      return {
        attemptId: attempt.attemptId,
        state: 'device-code',
        userCode,
        verificationUrl,
        expiresAt: step.expiresAt,
        ...(hint !== undefined ? { hint } : {}),
      }
    }
    case 'scanned': {
      const hint = optionalBoundedText(step.hint)
      return { attemptId: attempt.attemptId, state: 'scanned', ...(hint !== undefined ? { hint } : {}) }
    }
    case 'verify-code': {
      const prompt = optionalBoundedText(step.prompt)
      const minLength = step.minLength ?? 4
      const maxLength = step.maxLength ?? 12
      if (
        !Number.isSafeInteger(minLength) ||
        !Number.isSafeInteger(maxLength) ||
        minLength < 1 ||
        maxLength > 32 ||
        minLength > maxLength
      )
        throw rpcError('INVALID_PARAMS')
      if (step.expiresAt !== undefined && !validIsoDateTime(step.expiresAt)) throw rpcError('INVALID_PARAMS')
      attempt.lastVerifyBounds = { minLength, maxLength }
      return {
        attemptId: attempt.attemptId,
        state: 'verify-code',
        ...(prompt !== undefined ? { prompt } : {}),
        ...(step.minLength !== undefined ? { minLength } : {}),
        ...(step.maxLength !== undefined ? { maxLength } : {}),
        ...(step.expiresAt !== undefined ? { expiresAt: step.expiresAt } : {}),
      }
    }
    case 'completed':
      return persistCompletedStep(attempt, step, secrets, closeAttempt)
    case 'expired': {
      const message = optionalBoundedText(step.message)
      await closeAttempt(attempt, 'expired')
      return {
        attemptId: attempt.attemptId,
        state: 'expired',
        ...(message !== undefined ? { message } : {}),
      }
    }
    case 'failed': {
      const message = optionalBoundedText(step.message)
      const code = typeof step.code === 'string' && SAFE_FAILED_CODE.test(step.code) ? step.code : undefined
      await closeAttempt(attempt, 'failed')
      return {
        attemptId: attempt.attemptId,
        state: 'failed',
        ...(code !== undefined ? { code } : {}),
        ...(message !== undefined ? { message } : {}),
      }
    }
    default:
      throw rpcError('INVALID_PARAMS')
  }
}

export function createChannelAuthManager(deps: ChannelAuthManagerDeps): ChannelAuthManager {
  const maxConcurrent = deps.maxConcurrent ?? CHANNEL_AUTH_MAX_CONCURRENT
  const ttlMs = deps.ttlMs ?? CHANNEL_AUTH_TTL_MS
  const stepTimeoutMs = deps.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS
  const attempts = new Map<string, AuthAttempt>()
  let pendingStarts = 0
  let managerClosed = false

  const closeAttempt = async (attempt: AuthAttempt, reason: string): Promise<void> => {
    if (attempt.closed) return
    attempt.closed = true
    clearTimeout(attempt.timer)
    if (attempts.get(attempt.attemptId) === attempt) attempts.delete(attempt.attemptId)
    if (!attempt.abort.signal.aborted) attempt.abort.abort(reason)
    try {
      await attempt.flow.cancel?.()
    } catch {
      // Never propagate plugin cleanup exceptions.
    }
  }

  const runFlowCall = async (
    attempt: AuthAttempt,
    invoke: (signal: AbortSignal) => Promise<ChannelAuthStep>,
  ): Promise<ChannelAuthStepResult> => {
    attempt.busy = true
    const stepSignal = buildStepSignal(attempt.abort.signal, stepTimeoutMs)
    try {
      const step = await invoke(stepSignal.signal)
      attempt.assertCurrent()
      return await validateAndProcessStep(attempt, step, deps, closeAttempt)
    } catch (error) {
      await closeAttempt(attempt, 'error')
      if (isRpcError(error)) throw error
      if (attempt.abort.signal.aborted) throw rpcError('REQUEST_TIMEOUT')
      throw rpcError('INTERNAL_ERROR')
    } finally {
      stepSignal.dispose()
      attempt.busy = false
    }
  }

  const requireAttempt = (attemptId: string): AuthAttempt => {
    const attempt = attempts.get(attemptId)
    if (!attempt || attempt.closed) throw rpcError('SEMANTIC_REJECTED', { reason: 'CHANNEL_AUTH_NOT_FOUND' })
    try {
      attempt.assertCurrent()
    } catch {
      void closeAttempt(attempt, 'unloaded')
      throw rpcError('CAPABILITY_DENIED')
    }
    if (attempt.busy) throw rpcError('SEMANTIC_REJECTED', { reason: 'CHANNEL_AUTH_BUSY' })
    return attempt
  }

  return {
    async start(params) {
      if (managerClosed) throw rpcError('CAPABILITY_DENIED')
      if (attempts.size + pendingStarts >= maxConcurrent)
        throw rpcError('OVERLOADED', { reason: 'CHANNEL_AUTH_LIMIT' })
      const readProvider = deps.providers.get(params.extension)
      if (!readProvider) throw rpcError('CAPABILITY_DENIED')
      let entry: ChannelAuthProviderEntry
      try {
        entry = readProvider()
        entry.assertCurrent()
      } catch {
        throw rpcError('CAPABILITY_DENIED')
      }
      if (
        (params.mode !== 'qr' && params.mode !== 'device-code') ||
        !entry.manifest.auth?.modes.includes(params.mode) ||
        typeof entry.startAuth !== 'function'
      )
        throw rpcError('CAPABILITY_DENIED')
      const configChecked =
        params.config === undefined
          ? { ok: true as const, value: {} as JsonValue }
          : inspectJsonData(params.config)
      if (!configChecked.ok) throw rpcError('INVALID_PARAMS')

      pendingStarts++
      const attemptId = randomBytes(16).toString('hex')
      const abort = new AbortController()
      let attempt: AuthAttempt | undefined
      const timer = setTimeout(() => {
        if (attempt) void closeAttempt(attempt, 'timeout')
        else abort.abort('timeout')
      }, ttlMs)
      timer.unref?.()
      const startTimer = setTimeout(() => abort.abort('start-timeout'), stepTimeoutMs)
      startTimer.unref?.()
      try {
        const flow = await entry.startAuth({
          mode: params.mode,
          config: configChecked.value,
          signal: abort.signal,
          log: createAuthLog(deps.log, entry.extension, entry.manifest.id),
        })
        if (!flow || typeof flow.next !== 'function') throw rpcError('INTERNAL_ERROR')
        entry.assertCurrent()
        if (managerClosed || abort.signal.aborted) {
          await flow.cancel?.().catch(() => undefined)
          throw rpcError('CAPABILITY_DENIED')
        }
        attempt = {
          attemptId,
          extension: entry.extension,
          manifest: entry.manifest,
          capabilities: entry.capabilities,
          assertCurrent: entry.assertCurrent,
          flow,
          abort,
          timer,
          busy: false,
          closed: false,
        }
        attempts.set(attemptId, attempt)
      } catch (error) {
        clearTimeout(timer)
        if (!abort.signal.aborted) abort.abort('start-failed')
        if (isRpcError(error)) throw error
        throw rpcError('INTERNAL_ERROR')
      } finally {
        clearTimeout(startTimer)
        pendingStarts--
      }
      return runFlowCall(attempt, (signal) => attempt.flow.next(signal))
    },

    async poll(params) {
      const attempt = requireAttempt(params.attemptId)
      return runFlowCall(attempt, (signal) => attempt.flow.next(signal))
    },

    async submitCode(params) {
      const attempt = requireAttempt(params.attemptId)
      if (typeof attempt.flow.submitCode !== 'function') throw rpcError('CAPABILITY_DENIED')
      if (typeof params.code !== 'string' || hasControl(params.code)) throw rpcError('INVALID_PARAMS')
      const trimmed = params.code.trim()
      const minLength = attempt.lastVerifyBounds?.minLength ?? 4
      const maxLength = attempt.lastVerifyBounds?.maxLength ?? 12
      if (trimmed.length < minLength || trimmed.length > maxLength) throw rpcError('INVALID_PARAMS')
      return runFlowCall(attempt, (signal) => attempt.flow.submitCode!(trimmed, signal))
    },

    async cancel(params) {
      const attempt = attempts.get(params.attemptId)
      if (!attempt || attempt.closed) return { cancelled: false }
      await closeAttempt(attempt, 'cancelled')
      return { cancelled: true }
    },

    async cancelExtension(extension) {
      const matching = [...attempts.values()].filter((item) => item.extension === extension)
      await Promise.allSettled(matching.map((item) => closeAttempt(item, 'unloaded')))
    },

    async close() {
      managerClosed = true
      const active = [...attempts.values()]
      await Promise.allSettled(active.map((item) => closeAttempt(item, 'shutdown')))
    },
  }
}
