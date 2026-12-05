import { createHash, randomBytes } from 'node:crypto'
import type {
  ChannelAdapterLog,
  ChannelAuthFirstMessage,
  ChannelAuthFlow,
  ChannelAuthStep,
  ChannelConfiguration,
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
import { inspectJsonData, rpcError as protocolRpcError, validateAgainst } from '@agnes/protocol'
import { ContentBlock as ContentBlockSchema } from '@agnes/protocol/gen/session-v1'
import { createChannelAuthDeadline, createPrivateMessageWait } from './channel-auth-deadline.js'

export { createChannelAuthDeadline } from './channel-auth-deadline.js'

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
  sessionBinding?: {
    accountKey(refs: Record<string, string>): string | undefined
    configuration(): ChannelConfiguration
    status(): { state?: string; code?: string }
    canRemoveInstance?(instanceId: string): boolean
    canRefreshCredentials?(instance: ChannelConfiguration['instances'][number]): boolean
    prepareCredentialRotation?(
      previous: ChannelConfiguration['instances'][number],
      next: ChannelConfiguration['instances'][number],
      scope: { sessionId: string; workspace: string; accountId: string },
    ): boolean
    configure(config: ChannelConfiguration, revision: string): Promise<unknown>
  }
}>

type SessionBind = { bind?: { sessionId: string; instanceId?: string } }
type ChannelAuthMethod = 'start' | 'poll' | 'submitCode' | 'cancel'
type ChannelAuthParams<Method extends ChannelAuthMethod> = Omit<
  AppServerMethods[`_agnes/v1/channels.auth.${Method}`]['params'],
  'bind'
> &
  SessionBind

export type PreparedChannelAuthStep = {
  attemptId: string
  state: 'prepared'
  instanceId: string
  targetId: string
}
export type NewChannelAuthBinding = {
  sessionId: string
  workspace: string
  extension: string
  instanceId: string
  targetId: string
}
export type NewChannelAuthResult =
  | (Extract<ChannelAuthStepResult, { state: 'bound' }> & { sessionId: string })
  | Extract<ChannelAuthStepResult, { state: 'failed' }>

type ScopedAuthCallbacks = {
  firstMessage?(message: ChannelAuthFirstMessage): void
  privateMessageWait?(deadline: number): void
}

type ChannelAuthOperations = Readonly<{
  start(
    params: ChannelAuthParams<'start'>,
    scoped?: true,
    callbacks?: ScopedAuthCallbacks,
  ): Promise<ChannelAuthStepResult>
  poll(params: ChannelAuthParams<'poll'>): Promise<ChannelAuthStepResult>
  submitCode(params: ChannelAuthParams<'submitCode'>): Promise<ChannelAuthStepResult>
  cancel(
    params: ChannelAuthParams<'cancel'>,
  ): Promise<AppServerMethods['_agnes/v1/channels.auth.cancel']['result']>
}>

export type ChannelAuthControl = Pick<ChannelAuthOperations, 'cancel'> &
  Readonly<{
    start(
      params: ChannelAuthParams<'start'>,
      workspace?: string,
      newSessionAttemptId?: string,
    ): Promise<ChannelAuthStepResult>
    poll(
      params: ChannelAuthParams<'poll'>,
      workspace?: string,
    ): Promise<ChannelAuthStepResult | PreparedChannelAuthStep>
    submitCode(
      params: ChannelAuthParams<'submitCode'>,
      workspace?: string,
    ): Promise<ChannelAuthStepResult | PreparedChannelAuthStep>
    commitNew(
      params: Pick<NewChannelAuthBinding, 'sessionId' | 'workspace'> & { attemptId: string },
    ): Promise<NewChannelAuthResult>
    checkNew(params: NewChannelAuthBinding): Promise<boolean>
  }>

export type ChannelAuthManager = ChannelAuthOperations &
  Readonly<{
    discardCredentials(refs: readonly string[]): Promise<void>
    finishCredentialStage(attemptId: string, committed: boolean): void
    cancelExtension(extension: string): Promise<void>
    close(): Promise<void>
  }>

export type ChannelAuthManagerDeps = Readonly<{
  providers: ReadonlyMap<string, () => ChannelAuthProviderEntry>
  writeSecret?: ((ref: string, value: string) => Promise<void>) | undefined
  removeSecret?: ((ref: string) => Promise<void>) | undefined
  credentialStages?: ChannelAuthCredentialStages
  log?: Logger | undefined
  maxConcurrent?: number | undefined
  ttlMs?: number | undefined
  stepTimeoutMs?: number | undefined
}>

export type ChannelAuthCredentialStage = Readonly<{
  attemptId: string
  extension: string
  packageId: string
  expiresAt: number
  refs: readonly string[]
}>

export type ChannelAuthCredentialStages = Readonly<{
  reserve(stage: ChannelAuthCredentialStage): void
  finish(attemptId: string, committed: boolean): void
  reap(entry: ChannelAuthProviderEntry, signal: AbortSignal): Promise<void>
}>

type AuthAttempt = {
  attemptId: string
  extension: string
  manifest: ChannelManifest
  capabilities: PluginCapabilities | undefined
  assertCurrent: () => void
  flow: ChannelAuthFlow
  abort: AbortController
  deadline: ReturnType<typeof createChannelAuthDeadline>
  credentialStage?: { packageId: string; ttlMs: number }
  onFirstMessage?: (message: ChannelAuthFirstMessage) => void
  busy: boolean
  closed: boolean
  lastVerifyBounds?: { minLength: number; maxLength: number }
}

type SecretWriterDeps = Pick<ChannelAuthManagerDeps, 'writeSecret' | 'removeSecret' | 'credentialStages'>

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
    throw hostRpcError('INVALID_PARAMS')
  return value
}

function optionalBoundedText(value: unknown, max = MAX_TEXT_CHARS): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > max || hasControl(value))
    throw hostRpcError('INVALID_PARAMS')
  return value
}

function optionalRedactedBoundedText(value: unknown, max = MAX_TEXT_CHARS): string | undefined {
  const raw = optionalBoundedText(value, max)
  return raw === undefined ? undefined : redactSecrets(raw).slice(0, max)
}

const hostRpcErrors = new WeakSet<object>()

function hostRpcError(...args: Parameters<typeof protocolRpcError>): ReturnType<typeof protocolRpcError> {
  const error = protocolRpcError(...args)
  hostRpcErrors.add(error)
  return error
}

function isHostRpcError(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && hostRpcErrors.has(value))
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
    throw hostRpcError('INVALID_PARAMS')
  if (raw !== raw.trim()) throw hostRpcError('INVALID_PARAMS')
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw hostRpcError('INVALID_PARAMS')
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw hostRpcError('INVALID_PARAMS')
  const host = parsed.hostname.toLowerCase()
  const port = parsed.port || '443'
  const allowed = (allowedHosts ?? []).some((entry) => {
    const normalized = entry.trim().toLowerCase()
    if (!normalized) return false
    return (port === '443' && normalized === host) || normalized === `${host}:${port}`
  })
  if (!allowed) throw hostRpcError('CAPABILITY_DENIED')
  return parsed.href
}

function parseAccountMeta(raw: unknown): ChannelAuthAccountMeta | undefined {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) throw hostRpcError('INVALID_PARAMS')
  for (const key of Object.keys(raw)) {
    if (key !== 'accountId' && key !== 'displayName') throw hostRpcError('INVALID_PARAMS')
  }
  const accountId = raw.accountId !== undefined ? requireBoundedText(raw.accountId, 1, 256) : undefined
  const displayName = raw.displayName !== undefined ? requireBoundedText(raw.displayName, 1, 128) : undefined
  return {
    ...(accountId !== undefined ? { accountId } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
  }
}

function parseFirstMessage(raw: unknown): ChannelAuthFirstMessage {
  const checked = inspectJsonData(raw)
  const message = checked.ok ? checked.value : undefined
  if (
    !isPlainObject(message) ||
    !Array.isArray(message.content) ||
    message.content.length === 0 ||
    !message.content.every(
      (block) =>
        isPlainObject(block) &&
        (block.type === 'text' || block.type === 'image' || block.type === 'file') &&
        validateAgainst(ContentBlockSchema, block).ok,
    )
  )
    throw hostRpcError('INVALID_PARAMS')
  return {
    messageId: requireBoundedText(message.messageId, 1, 512),
    chatId: requireBoundedText(message.chatId, 1, 512),
    userId: requireBoundedText(message.userId, 1, 512),
    content: message.content as ChannelAuthFirstMessage['content'],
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
  const keyHash = createHash('sha256').update(key).digest('hex').slice(0, 8)
  const suffix = `-${keyHash}`
  const body = `ch-${providerId}-${nonce}-${keySlug}`.slice(0, 128 - suffix.length).replace(/-+$/, '')
  const slug = `${body}${suffix}`
  if (!SAFE_SLUG.test(slug) || slug.includes('..')) throw hostRpcError('CAPABILITY_DENIED')
  return slug
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined)
    return Promise.reject(new Error(typeof signal.reason === 'string' ? signal.reason : 'aborted'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error(typeof signal.reason === 'string' ? signal.reason : 'aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function assertAttemptWriteActive(attempt: AuthAttempt): void {
  try {
    attempt.assertCurrent()
  } catch {
    throw hostRpcError('CAPABILITY_DENIED')
  }
  if (attempt.closed || attempt.abort.signal.aborted) throw hostRpcError('CAPABILITY_DENIED')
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

const cancelledFlows = new WeakSet<object>()

async function cancelFlowOnce(flow: unknown, stepTimeoutMs: number): Promise<void> {
  if (!flow || typeof flow !== 'object') return
  const candidate = flow as Partial<ChannelAuthFlow>
  if (typeof candidate.cancel !== 'function' || cancelledFlows.has(flow)) return
  cancelledFlows.add(flow)
  const cancelAbort = new AbortController()
  const cancelTimer = setTimeout(() => cancelAbort.abort('cancel-timeout'), Math.min(stepTimeoutMs, 5_000))
  cancelTimer.unref?.()
  try {
    await raceWithSignal(
      Promise.resolve().then(() => candidate.cancel?.()),
      cancelAbort.signal,
    )
  } catch {
    // Never propagate plugin cleanup exceptions or timeouts.
  } finally {
    clearTimeout(cancelTimer)
  }
}

async function persistCompletedStep(
  attempt: AuthAttempt,
  step: Extract<ChannelAuthStep, { state: 'completed' }>,
  secrets: SecretWriterDeps,
  closeAttempt: (attempt: AuthAttempt, reason: string) => Promise<void>,
): Promise<ChannelAuthStepResult> {
  if (!isPlainObject(step.credentials)) throw hostRpcError('INVALID_PARAMS')
  const declaredKeys = new Set(attempt.manifest.auth?.credentialKeys ?? [])
  if (declaredKeys.size === 0) throw hostRpcError('CAPABILITY_DENIED')
  const entries = Object.entries(step.credentials)
  try {
    if (entries.length === 0 || entries.length > 32) throw hostRpcError('INVALID_PARAMS')
    for (const [key] of entries) {
      if (!declaredKeys.has(key)) throw hostRpcError('CAPABILITY_DENIED')
    }
    for (const requiredKey of attempt.manifest.credentials.required) {
      if (declaredKeys.has(requiredKey) && !Object.hasOwn(step.credentials, requiredKey))
        throw hostRpcError('INVALID_PARAMS')
    }
    for (const [, rawValue] of entries) {
      if (
        typeof rawValue !== 'string' ||
        rawValue.length === 0 ||
        rawValue.length > MAX_SECRET_CHARS ||
        hasControl(rawValue)
      )
        throw hostRpcError('INVALID_PARAMS')
    }
    const grants = attempt.capabilities?.secrets ?? []
    const namespace = resolveAuthorizedSecretNamespace(attempt.manifest.id, grants)
    if (!namespace || !secrets.writeSecret) throw hostRpcError('CAPABILITY_DENIED')
    const accountMeta = parseAccountMeta(step.accountMeta)
    const firstMessage =
      attempt.onFirstMessage && step.firstMessage !== undefined
        ? parseFirstMessage(step.firstMessage)
        : undefined
    const nonce = randomBytes(8).toString('hex')
    const planned = entries.map(([key, value]) => {
      const slug = makeCredentialSlug(attempt.manifest.id, nonce, key)
      const ref = `secret://${namespace}/${slug}`
      if (!SECRET_REF.test(ref) || !grantMatchesRef(grants, ref)) throw hostRpcError('CAPABILITY_DENIED')
      return { key, ref, value }
    })
    if (new Set(planned.map((item) => item.ref)).size !== planned.length)
      throw hostRpcError('CAPABILITY_DENIED')
    assertAttemptWriteActive(attempt)
    const written: string[] = []
    if (attempt.credentialStage) {
      secrets.credentialStages?.reserve({
        attemptId: attempt.attemptId,
        extension: attempt.extension,
        packageId: attempt.credentialStage.packageId,
        expiresAt: Date.now() + attempt.credentialStage.ttlMs,
        refs: planned.map((item) => item.ref),
      })
    }
    try {
      for (const item of planned) {
        assertAttemptWriteActive(attempt)
        await secrets.writeSecret(item.ref, item.value)
        written.push(item.ref)
      }
      assertAttemptWriteActive(attempt)
    } catch (error) {
      for (const ref of written) {
        try {
          await secrets.removeSecret?.(ref)
        } catch {
          // Best-effort rollback of partial credential writes.
        }
      }
      if (attempt.credentialStage) secrets.credentialStages?.finish(attempt.attemptId, false)
      if (isHostRpcError(error)) throw error
      throw hostRpcError('INTERNAL_ERROR')
    }
    const credentialRefs: Record<string, string> = {}
    for (const item of planned) credentialRefs[item.key] = item.ref
    if (firstMessage) attempt.onFirstMessage?.(firstMessage)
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
  if (!isPlainObject(rawStep) || typeof rawStep.state !== 'string') throw hostRpcError('INVALID_PARAMS')
  const step = rawStep as ChannelAuthStep
  delete attempt.lastVerifyBounds
  switch (step.state) {
    case 'qr': {
      const qrPayload = requireBoundedText(step.qrPayload, 1, MAX_QR_PAYLOAD_CHARS)
      if (!validIsoDateTime(step.expiresAt)) throw hostRpcError('INVALID_PARAMS')
      const hint = optionalRedactedBoundedText(step.hint)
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
      if (!validIsoDateTime(step.expiresAt)) throw hostRpcError('INVALID_PARAMS')
      const hint = optionalRedactedBoundedText(step.hint)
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
      const hint = optionalRedactedBoundedText(step.hint)
      return { attemptId: attempt.attemptId, state: 'scanned', ...(hint !== undefined ? { hint } : {}) }
    }
    case 'verify-code': {
      const prompt = optionalRedactedBoundedText(step.prompt)
      const minLength = step.minLength ?? 4
      const maxLength = step.maxLength ?? 12
      if (
        !Number.isSafeInteger(minLength) ||
        !Number.isSafeInteger(maxLength) ||
        minLength < 1 ||
        maxLength > 32 ||
        minLength > maxLength
      )
        throw hostRpcError('INVALID_PARAMS')
      if (step.expiresAt !== undefined && !validIsoDateTime(step.expiresAt))
        throw hostRpcError('INVALID_PARAMS')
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
      const message = optionalRedactedBoundedText(step.message)
      await closeAttempt(attempt, 'expired')
      return {
        attemptId: attempt.attemptId,
        state: 'expired',
        ...(message !== undefined ? { message } : {}),
      }
    }
    case 'failed': {
      const message = optionalRedactedBoundedText(step.message)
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
      throw hostRpcError('INVALID_PARAMS')
  }
}

export function createChannelAuthManager(deps: ChannelAuthManagerDeps): ChannelAuthManager {
  const maxConcurrent = deps.maxConcurrent ?? CHANNEL_AUTH_MAX_CONCURRENT
  const ttlMs = deps.ttlMs ?? CHANNEL_AUTH_TTL_MS
  const stepTimeoutMs = deps.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS
  const attempts = new Map<string, AuthAttempt>()
  const pendingStarts = new Set<{ extension: string; abort: AbortController }>()
  let managerClosed = false

  const closeAttempt = async (attempt: AuthAttempt, reason: string): Promise<void> => {
    if (attempt.closed) return
    attempt.closed = true
    attempt.deadline.close()
    if (attempts.get(attempt.attemptId) === attempt) attempts.delete(attempt.attemptId)
    if (!attempt.abort.signal.aborted) attempt.abort.abort(reason)
    await cancelFlowOnce(attempt.flow, stepTimeoutMs)
  }

  const runFlowCall = async (
    attempt: AuthAttempt,
    invoke: (signal: AbortSignal) => Promise<ChannelAuthStep>,
  ): Promise<ChannelAuthStepResult> => {
    attempt.busy = true
    const stepSignal = buildStepSignal(attempt.abort.signal, stepTimeoutMs)
    try {
      const step = await raceWithSignal(
        Promise.resolve().then(() => invoke(stepSignal.signal)),
        stepSignal.signal,
      )
      try {
        attempt.assertCurrent()
      } catch {
        throw hostRpcError('CAPABILITY_DENIED')
      }
      if (managerClosed || attempt.closed || attempt.abort.signal.aborted || stepSignal.signal.aborted) {
        const reason = attempt.abort.signal.aborted
          ? attempt.abort.signal.reason
          : stepSignal.signal.aborted
            ? stepSignal.signal.reason
            : undefined
        if (reason === 'timeout' || reason === 'step-timeout') throw hostRpcError('REQUEST_TIMEOUT')
        throw hostRpcError('CAPABILITY_DENIED')
      }
      return await validateAndProcessStep(attempt, step, deps, closeAttempt)
    } catch (error) {
      let current = true
      try {
        attempt.assertCurrent()
      } catch {
        current = false
      }
      const abortReason = attempt.abort.signal.aborted ? attempt.abort.signal.reason : undefined
      const stepReason = stepSignal.signal.aborted ? stepSignal.signal.reason : undefined
      const unloadedOrClosed =
        !current ||
        managerClosed ||
        abortReason === 'unloaded' ||
        abortReason === 'shutdown' ||
        abortReason === 'cancelled'
      const timedOut = abortReason === 'timeout' || stepReason === 'timeout' || stepReason === 'step-timeout'
      await closeAttempt(
        attempt,
        unloadedOrClosed ? (abortReason === 'cancelled' ? 'cancelled' : 'unloaded') : 'error',
      )
      if (unloadedOrClosed) throw hostRpcError('CAPABILITY_DENIED')
      if (isHostRpcError(error)) throw error
      if (timedOut) throw hostRpcError('REQUEST_TIMEOUT')
      throw hostRpcError('INTERNAL_ERROR')
    } finally {
      stepSignal.dispose()
      attempt.busy = false
    }
  }

  const requireAttempt = (attemptId: string): AuthAttempt => {
    const attempt = attempts.get(attemptId)
    if (!attempt || attempt.closed)
      throw hostRpcError('SEMANTIC_REJECTED', { reason: 'CHANNEL_AUTH_NOT_FOUND' })
    try {
      attempt.assertCurrent()
    } catch {
      void closeAttempt(attempt, 'unloaded')
      throw hostRpcError('CAPABILITY_DENIED')
    }
    if (attempt.busy) throw hostRpcError('SEMANTIC_REJECTED', { reason: 'CHANNEL_AUTH_BUSY' })
    return attempt
  }

  return {
    async discardCredentials(refs) {
      for (const ref of refs) await deps.removeSecret?.(ref)
    },
    finishCredentialStage(attemptId, committed) {
      deps.credentialStages?.finish(attemptId, committed)
    },
    async start(params, scoped, callbacks) {
      if (params.bind !== undefined) throw hostRpcError('CAPABILITY_DENIED')
      if (managerClosed) throw hostRpcError('CAPABILITY_DENIED')
      if (attempts.size + pendingStarts.size >= maxConcurrent)
        throw hostRpcError('OVERLOADED', { reason: 'CHANNEL_AUTH_LIMIT' })
      const readProvider = deps.providers.get(params.extension)
      if (!readProvider) throw hostRpcError('CAPABILITY_DENIED')
      let entry: ChannelAuthProviderEntry
      try {
        entry = readProvider()
        entry.assertCurrent()
      } catch {
        throw hostRpcError('CAPABILITY_DENIED')
      }
      if (
        (params.mode !== 'qr' && params.mode !== 'device-code') ||
        !entry.manifest.auth?.modes.includes(params.mode) ||
        typeof entry.startAuth !== 'function'
      )
        throw hostRpcError('CAPABILITY_DENIED')
      const configChecked =
        params.config === undefined
          ? { ok: true as const, value: {} as JsonValue }
          : inspectJsonData(params.config)
      if (!configChecked.ok) throw hostRpcError('INVALID_PARAMS')

      const attemptId = randomBytes(16).toString('hex')
      const abort = new AbortController()
      const pendingEntry = { extension: entry.extension, abort }
      pendingStarts.add(pendingEntry)
      let attempt: AuthAttempt | undefined
      const deadline = createChannelAuthDeadline(ttlMs, () => {
        if (attempt) void closeAttempt(attempt, 'timeout')
        else abort.abort('timeout')
      })
      const privateMessageWait =
        scoped &&
        params.mode === 'qr' &&
        entry.manifest.id === 'feishu' &&
        entry.manifest.auth.sessionBinding &&
        entry.sessionBinding
          ? createPrivateMessageWait(
              entry,
              abort.signal,
              deadline,
              CHANNEL_AUTH_TTL_MS,
              callbacks?.privateMessageWait,
            )
          : undefined
      const startTimer = setTimeout(() => abort.abort('start-timeout'), stepTimeoutMs)
      startTimer.unref?.()
      let producedFlow: ChannelAuthFlow | undefined
      try {
        if (scoped && deps.credentialStages) {
          await raceWithSignal(deps.credentialStages.reap(entry, abort.signal), abort.signal)
          abort.signal.throwIfAborted()
          entry.assertCurrent()
        }
        const startPromise = Promise.resolve().then(() =>
          entry.startAuth!({
            mode: params.mode,
            config: configChecked.value,
            signal: abort.signal,
            log: createAuthLog(deps.log, entry.extension, entry.manifest.id),
            ...(privateMessageWait ? { beginPrivateMessageWait: privateMessageWait } : {}),
          }),
        )
        void startPromise
          .then(
            (lateFlow) => {
              if ((managerClosed || abort.signal.aborted) && !attempt) {
                return cancelFlowOnce(lateFlow, stepTimeoutMs)
              }
              return undefined
            },
            () => undefined,
          )
          .catch(() => undefined)
        const flow = await raceWithSignal(startPromise, abort.signal)
        producedFlow = flow
        if (!flow || typeof flow.next !== 'function') throw hostRpcError('INTERNAL_ERROR')
        try {
          entry.assertCurrent()
        } catch {
          throw hostRpcError('CAPABILITY_DENIED')
        }
        if (managerClosed || abort.signal.aborted) {
          const reason = abort.signal.aborted ? abort.signal.reason : undefined
          if (reason === 'start-timeout' || reason === 'timeout') throw hostRpcError('REQUEST_TIMEOUT')
          throw hostRpcError('CAPABILITY_DENIED')
        }
        attempt = {
          attemptId,
          extension: entry.extension,
          manifest: entry.manifest,
          capabilities: entry.capabilities,
          assertCurrent: entry.assertCurrent,
          flow,
          abort,
          deadline,
          ...(scoped ? { credentialStage: { packageId: entry.packageId, ttlMs } } : {}),
          ...(scoped && callbacks?.firstMessage ? { onFirstMessage: callbacks.firstMessage } : {}),
          busy: false,
          closed: false,
        }
        attempts.set(attemptId, attempt)
      } catch (error) {
        deadline.close()
        let current = true
        try {
          entry.assertCurrent()
        } catch {
          current = false
        }
        const abortReason = abort.signal.aborted ? abort.signal.reason : undefined
        const unloadedOrClosed =
          !current || managerClosed || abortReason === 'unloaded' || abortReason === 'shutdown'
        if (!abort.signal.aborted) abort.abort('start-failed')
        if (!attempt && producedFlow) await cancelFlowOnce(producedFlow, stepTimeoutMs)
        if (unloadedOrClosed) throw hostRpcError('CAPABILITY_DENIED')
        if (isHostRpcError(error)) throw error
        if (abortReason === 'start-timeout' || abortReason === 'timeout')
          throw hostRpcError('REQUEST_TIMEOUT')
        throw hostRpcError('INTERNAL_ERROR')
      } finally {
        clearTimeout(startTimer)
        pendingStarts.delete(pendingEntry)
      }
      return runFlowCall(attempt, (signal) => attempt.flow.next(signal))
    },

    async poll(params) {
      if (params.bind !== undefined) throw hostRpcError('CAPABILITY_DENIED')
      const attempt = requireAttempt(params.attemptId)
      return runFlowCall(attempt, (signal) => attempt.flow.next(signal))
    },

    async submitCode(params) {
      if (params.bind !== undefined) throw hostRpcError('CAPABILITY_DENIED')
      const attempt = requireAttempt(params.attemptId)
      if (typeof attempt.flow.submitCode !== 'function') throw hostRpcError('CAPABILITY_DENIED')
      if (typeof params.code !== 'string' || hasControl(params.code)) throw hostRpcError('INVALID_PARAMS')
      const trimmed = params.code.trim()
      const minLength = attempt.lastVerifyBounds?.minLength ?? 4
      const maxLength = attempt.lastVerifyBounds?.maxLength ?? 12
      if (trimmed.length < minLength || trimmed.length > maxLength) throw hostRpcError('INVALID_PARAMS')
      return runFlowCall(attempt, (signal) => attempt.flow.submitCode!(trimmed, signal))
    },

    async cancel(params) {
      const attempt = attempts.get(params.attemptId)
      if (!attempt || attempt.closed) return { cancelled: false }
      await closeAttempt(attempt, 'cancelled')
      return { cancelled: true }
    },

    async cancelExtension(extension) {
      for (const pending of pendingStarts) {
        if (pending.extension === extension && !pending.abort.signal.aborted) {
          pending.abort.abort('unloaded')
        }
      }
      const matching = [...attempts.values()].filter((item) => item.extension === extension)
      await Promise.allSettled(matching.map((item) => closeAttempt(item, 'unloaded')))
    },

    async close() {
      managerClosed = true
      for (const pending of pendingStarts) {
        if (!pending.abort.signal.aborted) pending.abort.abort('shutdown')
      }
      const active = [...attempts.values()]
      await Promise.allSettled(active.map((item) => closeAttempt(item, 'shutdown')))
    },
  }
}
