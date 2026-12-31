import { createHmac } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isLoopbackFeedUrl } from '../src/updater/keys.mjs'
import { isStrictSemver } from '../src/updater/semver.mjs'
import { CANONICAL_PLATFORM_ASSETS } from './release-manifest.mjs'

const ALLOWED_WEBHOOK_HOSTS = new Set(['open.feishu.cn', 'open.larksuite.com'])
const WEBHOOK_PATH_PREFIX = '/open-apis/bot/v2/hook/'
const HOOK_ID_RE = /^[A-Za-z0-9_-]+$/u
const QA_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u
const HEX_40 = /^[a-f0-9]{40}$/u
const DIGITS_RE = /^\d+$/u
const ALLOWED_SIGNING_MODES = new Set(['release', 'fixed'])
const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_RETRIES = 1
const DEFAULT_RETRY_DELAY_MS = 2_000

const PLATFORM_BUTTON_SPECS = Object.freeze({
  'darwin-arm64': { label: 'macOS (Apple Silicon)', type: 'primary' },
  'darwin-x64': { label: 'macOS (Intel)', type: 'default' },
  'win32-x64': { label: 'Windows (x64)', type: 'default' },
})

export function collectRedactionSecrets({ webhookUrl = '', webhookSecret = '', qaRepo = '' } = {}) {
  const secrets = []
  const add = (value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed.length >= 3) secrets.push(trimmed)
  }

  const trimmedUrl = typeof webhookUrl === 'string' ? webhookUrl.trim() : ''
  if (trimmedUrl.length > 0) {
    add(trimmedUrl)
    let pathname = ''
    try {
      const parsed = new URL(trimmedUrl)
      add(parsed.href)
      pathname = parsed.pathname
    } catch {
      pathname = trimmedUrl.split(/[?#]/u, 1)[0] ?? ''
    }
    add(pathname)
    const hookPrefixIndex = pathname.indexOf(WEBHOOK_PATH_PREFIX)
    if (hookPrefixIndex !== -1) {
      const suffix = pathname.slice(hookPrefixIndex + WEBHOOK_PATH_PREFIX.length)
      add(suffix)
      const suffixSegments = suffix.split('/').filter(Boolean)
      add(suffixSegments.at(-1))
    } else if (pathname.includes('/')) {
      const last = pathname.split('/').filter(Boolean).at(-1)
      if (last && last !== 'hook') add(last)
    }
  }

  add(webhookSecret)
  const trimmedRepo = typeof qaRepo === 'string' ? qaRepo.trim() : ''
  if (trimmedRepo.length > 0) {
    add(trimmedRepo)
    add(`https://github.com/${trimmedRepo}`)
  }
  return secrets
}

export function sanitizeLogText(text, secrets = []) {
  let output = String(text ?? '')
  const candidates = new Set()
  for (const raw of secrets) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed.length < 3) continue
    candidates.add(trimmed)
    const encoded = encodeURIComponent(trimmed)
    if (encoded !== trimmed && encoded.length >= 3) {
      candidates.add(encoded)
    }
  }
  const ordered = [...candidates].sort((left, right) => right.length - left.length)
  for (const secret of ordered) {
    output = output.replaceAll(secret, '[REDACTED]')
  }
  return output
}

export function validateWebhookUrl(rawUrl, { allowLoopback = false } = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('Feishu webhook URL must be a non-empty string.')
  }
  const trimmed = rawUrl.trim()
  if (allowLoopback) {
    const loopback = isLoopbackFeedUrl(trimmed)
    if (loopback) return loopback
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error(
      'Feishu webhook URL must use https://open.feishu.cn/open-apis/bot/v2/hook/<id> or https://open.larksuite.com/open-apis/bot/v2/hook/<id>.',
    )
  }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Feishu webhook URL is not a valid URL.')
  }
  if (
    parsed.protocol !== 'https:' ||
    !ALLOWED_WEBHOOK_HOSTS.has(parsed.hostname) ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error(
      'Feishu webhook URL must use https://open.feishu.cn/open-apis/bot/v2/hook/<id> or https://open.larksuite.com/open-apis/bot/v2/hook/<id>.',
    )
  }
  if (!parsed.pathname.startsWith(WEBHOOK_PATH_PREFIX)) {
    throw new Error('Feishu webhook URL path must start with /open-apis/bot/v2/hook/.')
  }
  const hookId = parsed.pathname.slice(WEBHOOK_PATH_PREFIX.length)
  if (!HOOK_ID_RE.test(hookId) || trimmed !== `https://${parsed.hostname}${WEBHOOK_PATH_PREFIX}${hookId}`) {
    throw new Error('Feishu webhook URL must include a valid hook identifier.')
  }
  return parsed
}

function hasControlChar(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function assertCleanField(value, name) {
  if (typeof value !== 'string') {
    throw new Error(`Missing required field "${name}".`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0 || hasControlChar(trimmed)) {
    throw new Error(`Invalid field "${name}".`)
  }
  return trimmed
}

function validateQaRepo(rawRepo) {
  if (typeof rawRepo !== 'string') {
    throw new Error('Missing required field "qaRepo".')
  }
  const trimmed = rawRepo.trim()
  if (!QA_REPO_RE.test(trimmed)) {
    throw new Error('Invalid "qaRepo" format. Expected <owner>/<repo>.')
  }
  const [owner, repo] = trimmed.split('/')
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new Error('Invalid "qaRepo" format. Expected <owner>/<repo>.')
  }
  return trimmed
}

function validateRunUrl(rawRunUrl) {
  const trimmed = assertCleanField(rawRunUrl, 'runUrl')
  if (trimmed.includes('(') || trimmed.includes(')')) {
    throw new Error('Invalid "runUrl". Expected an https URL without parentheses.')
  }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid "runUrl". Expected an https URL.')
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.href.includes('(') ||
    parsed.href.includes(')')
  ) {
    throw new Error('Invalid "runUrl". Expected an https URL without credentials or parentheses.')
  }
  return parsed.href
}

export function escapeLarkMd(value) {
  return String(value ?? '')
    .replaceAll('\\', '\\\\')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/([*_~`[\]()])/gu, '\\$1')
}

export function validateNotificationInput(input, { allowLoopback = false, requireWebhookUrl = false } = {}) {
  if (!input || typeof input !== 'object') {
    throw new Error('Notification input must be an object.')
  }
  const webhookUrl = typeof input.webhookUrl === 'string' ? input.webhookUrl.trim() : ''
  const webhookSecret = typeof input.webhookSecret === 'string' ? input.webhookSecret.trim() : ''
  const parsedWebhookUrl =
    requireWebhookUrl || webhookUrl.length > 0 ? validateWebhookUrl(webhookUrl, { allowLoopback }) : null

  const qaRepo = validateQaRepo(input.qaRepo)
  const version = assertCleanField(input.version, 'version')
  if (!isStrictSemver(version)) {
    throw new Error(`Invalid version "${version}". Expected strict 3-part SemVer.`)
  }
  const commit = assertCleanField(input.commit, 'commit')
  if (!HEX_40.test(commit)) {
    throw new Error('Invalid commit SHA. Expected 40-char lowercase hex.')
  }
  const qaTag = assertCleanField(input.qaTag, 'qaTag')
  const expectedQaTag = `qa-v${version}-${commit.slice(0, 8)}`
  if (qaTag !== expectedQaTag) {
    throw new Error(`Invalid qaTag "${qaTag}". Expected "${expectedQaTag}".`)
  }
  const sourceRef = assertCleanField(input.sourceRef, 'sourceRef')
  const macosSigningMode = assertCleanField(input.macosSigningMode, 'macosSigningMode')
  if (!ALLOWED_SIGNING_MODES.has(macosSigningMode)) {
    throw new Error(`Invalid macosSigningMode "${macosSigningMode}". Expected "release" or "fixed".`)
  }
  const triggerActor = assertCleanField(input.triggerActor, 'triggerActor')
  const runId = assertCleanField(input.runId, 'runId')
  if (!DIGITS_RE.test(runId)) {
    throw new Error(`Invalid runId "${runId}". Expected digits only.`)
  }
  const runNumber =
    input.runNumber === undefined || input.runNumber === null || String(input.runNumber).trim() === ''
      ? ''
      : assertCleanField(String(input.runNumber), 'runNumber')
  if (runNumber !== '' && !DIGITS_RE.test(runNumber)) {
    throw new Error(`Invalid runNumber "${runNumber}". Expected digits only.`)
  }
  const runUrl = validateRunUrl(input.runUrl)

  return {
    webhookUrl: parsedWebhookUrl ? parsedWebhookUrl.href : '',
    webhookSecret,
    qaRepo,
    qaTag,
    version,
    commit,
    sourceRef,
    macosSigningMode,
    triggerActor,
    runId,
    runNumber,
    runUrl,
  }
}

export function computeFeishuSignature(secret, timestampSeconds) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('Feishu signing secret must be a non-empty string.')
  }
  const ts = typeof timestampSeconds === 'number' ? String(timestampSeconds) : timestampSeconds
  if (typeof ts !== 'string' || !/^\d+$/u.test(ts)) {
    throw new Error('Feishu timestamp must be Unix epoch seconds.')
  }
  return createHmac('sha256', Buffer.from(`${ts}\n${secret}`, 'utf8'))
    .update('')
    .digest('base64')
}

export function buildQaSuccessCardPayload(input, { nowMs = Date.now(), allowLoopback = false } = {}) {
  if (!Number.isFinite(nowMs)) {
    throw new Error('nowMs must be a finite number.')
  }
  const normalized = validateNotificationInput(input, { allowLoopback, requireWebhookUrl: false })
  const shortCommit = normalized.commit.slice(0, 8)
  const runLabel = normalized.runNumber ? `#${normalized.runNumber}` : `#${normalized.runId}`
  const releaseBaseUrl = `https://github.com/${normalized.qaRepo}/releases`

  const platformButtons = CANONICAL_PLATFORM_ASSETS.map((spec) => {
    const buttonSpec = PLATFORM_BUTTON_SPECS[spec.platformKey]
    if (!buttonSpec) {
      throw new Error(`Unsupported canonical platformKey "${spec.platformKey}".`)
    }
    return {
      tag: 'button',
      text: { tag: 'plain_text', content: buttonSpec.label },
      type: buttonSpec.type,
      url: `${releaseBaseUrl}/download/${normalized.qaTag}/${spec.filename}`,
    }
  })

  const releasePageButton = {
    tag: 'button',
    text: { tag: 'plain_text', content: '查看 QA Release' },
    type: 'default',
    url: `${releaseBaseUrl}/tag/${normalized.qaTag}`,
  }

  const safeSourceRef = escapeLarkMd(normalized.sourceRef)
  const safeTriggerActor = escapeLarkMd(normalized.triggerActor)
  const bodyLines = [
    `**QA Tag** \`${normalized.qaTag}\``,
    `**版本** ${normalized.version} · **分支** ${safeSourceRef}`,
    `**提交** \`${shortCommit}\` · **签名** ${normalized.macosSigningMode}`,
    `**触发人** ${safeTriggerActor}`,
    `**流水线** [Release Desktop ${runLabel}](${normalized.runUrl})`,
    '安装包已发布至私有 QA Release（需私有仓 Read 权限），尚未发布至公开 latest',
  ]

  const payload = {
    msg_type: 'interactive',
    card: {
      config: {
        wide_screen_mode: true,
      },
      header: {
        template: 'green',
        title: {
          tag: 'plain_text',
          content: `AGH QA 打包成功 · v${normalized.version} (${shortCommit})`,
        },
      },
      elements: [
        {
          tag: 'div',
          text: {
            tag: 'lark_md',
            content: bodyLines.join('\n'),
          },
        },
        {
          tag: 'hr',
        },
        {
          tag: 'action',
          actions: [...platformButtons, releasePageButton],
        },
      ],
    },
  }

  if (normalized.webhookSecret.length > 0) {
    const timestamp = String(Math.floor(nowMs / 1000))
    payload.timestamp = timestamp
    payload.sign = computeFeishuSignature(normalized.webhookSecret, timestamp)
  }

  return payload
}

function sleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms)
  })
}

async function postWebhookAttempt({ url, payload, timeoutMs, fetchImpl, secrets }) {
  let response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const detail = sanitizeLogText(error instanceof Error ? error.message : String(error), secrets)
    return { ok: false, retryable: true, message: `network error (${detail})` }
  }

  let rawBody = ''
  try {
    rawBody = await response.text()
  } catch (error) {
    if (response.ok) {
      const detail = sanitizeLogText(error instanceof Error ? error.message : String(error), secrets)
      return { ok: false, retryable: true, message: `network error (${detail})` }
    }
  }
  if (!response.ok) {
    const retryable = response.status === 429 || response.status >= 500
    return { ok: false, retryable, message: `HTTP ${response.status}` }
  }

  let data
  try {
    data = JSON.parse(rawBody)
  } catch {
    return { ok: false, retryable: false, message: `invalid JSON response (HTTP ${response.status})` }
  }

  if (data?.code === 0 || data?.StatusCode === 0) {
    return { ok: true }
  }

  const code = data?.code ?? data?.StatusCode ?? 'unknown'
  const rawMsg = data?.msg ?? data?.StatusMessage ?? ''
  const safeMsg = sanitizeLogText(String(rawMsg), secrets)
  const suffix = safeMsg ? `, msg=${safeMsg}` : ''
  return {
    ok: false,
    retryable: false,
    message: `Feishu API error (code=${String(code)}${suffix})`,
  }
}

export async function sendQaFeishuNotification(
  input,
  {
    allowLoopback = false,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    nowMs,
    fetchImpl = globalThis.fetch,
  } = {},
) {
  const rawWebhookUrl = typeof input?.webhookUrl === 'string' ? input.webhookUrl.trim() : ''
  if (rawWebhookUrl.length === 0) {
    const qaTag = typeof input?.qaTag === 'string' ? input.qaTag.trim() : ''
    return { status: 'skipped', qaTag, signed: false }
  }

  const normalized = validateNotificationInput(input, { allowLoopback, requireWebhookUrl: true })
  const parsedUrl = validateWebhookUrl(normalized.webhookUrl, { allowLoopback })
  const secrets = collectRedactionSecrets({
    webhookUrl: rawWebhookUrl,
    webhookSecret: normalized.webhookSecret,
    qaRepo: normalized.qaRepo,
  })

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const attemptNowMs = typeof nowMs === 'function' ? nowMs() : (nowMs ?? Date.now())
    const payload = buildQaSuccessCardPayload(normalized, { nowMs: attemptNowMs, allowLoopback })
    const outcome = await postWebhookAttempt({
      url: parsedUrl.href,
      payload,
      timeoutMs,
      fetchImpl,
      secrets,
    })
    if (outcome.ok) {
      return {
        status: 'sent',
        qaTag: normalized.qaTag,
        signed: normalized.webhookSecret.length > 0,
      }
    }
    if (!outcome.retryable || attempt >= maxRetries) {
      throw new Error(
        sanitizeLogText(
          `Failed to send Feishu QA notification after ${attempt + 1} attempt(s): ${outcome.message}`,
          secrets,
        ),
      )
    }
    await sleep(retryDelayMs)
  }

  throw new Error('Failed to send Feishu QA notification.')
}

function parseCliArgs(argv) {
  let allowLoopback = false
  for (const arg of argv) {
    if (arg === '--allow-loopback') {
      allowLoopback = true
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return { allowLoopback }
}

function readInputFromEnv(env) {
  return {
    webhookUrl: env.AGH_QA_FEISHU_WEBHOOK_URL ?? '',
    webhookSecret: env.AGH_QA_FEISHU_WEBHOOK_SECRET ?? '',
    qaRepo: env.QA_REPO ?? '',
    qaTag: env.QA_TAG ?? '',
    version: env.VERSION ?? '',
    commit: env.COMMIT ?? '',
    sourceRef: env.SOURCE_REF ?? '',
    macosSigningMode: env.MACOS_SIGNING_MODE ?? '',
    triggerActor: env.TRIGGER_ACTOR ?? '',
    runId: env.RUN_ID ?? '',
    runNumber: env.RUN_NUMBER ?? '',
    runUrl: env.RUN_URL ?? '',
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectEntry) {
  const envSecrets = collectRedactionSecrets({
    webhookUrl: process.env.AGH_QA_FEISHU_WEBHOOK_URL ?? '',
    webhookSecret: process.env.AGH_QA_FEISHU_WEBHOOK_SECRET ?? '',
    qaRepo: process.env.QA_REPO ?? '',
  })
  try {
    const { allowLoopback } = parseCliArgs(process.argv.slice(2))
    const result = await sendQaFeishuNotification(readInputFromEnv(process.env), { allowLoopback })
    if (result.status === 'skipped') {
      process.stdout.write(
        'Skipped Feishu QA notification because AGH_QA_FEISHU_WEBHOOK_URL is not configured.\n',
      )
    } else {
      process.stdout.write(
        `Sent Feishu QA notification for ${result.qaTag} (signed=${String(result.signed)}).\n`,
      )
    }
  } catch (error) {
    const message = sanitizeLogText(error instanceof Error ? error.message : String(error), envSecrets)
    process.stderr.write(`${message}\n`)
    process.exit(1)
  }
}
