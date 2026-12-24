import { verify } from 'node:crypto'
import { DESKTOP_UPDATE_PUBLIC_KEYS, resolvePublicKey } from './keys.mjs'
import { isStrictSemver } from './semver.mjs'

export const MAX_MANIFEST_BYTES = 256 * 1024
export const MAX_ASSET_BYTES = 2 * 1024 * 1024 * 1024
export const MAX_REDIRECTS = 5

const PRODUCTION_REPO_BASE = 'https://github.com/AgnesAI-Labs/agnes-harness'
const PRODUCTION_DOWNLOAD_PREFIX = `${PRODUCTION_REPO_BASE}/releases/download/`
const PRODUCTION_ALLOWED_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
])
const PLATFORM_FORMATS = Object.freeze({
  'darwin-arm64': 'dmg',
  'darwin-x64': 'dmg',
  'win32-x64': 'inno-setup',
})
const SAFE_FILENAME = /^[A-Za-z0-9._-]+$/u
const HEX_40 = /^[a-f0-9]{40}$/u
const HEX_64 = /^[a-f0-9]{64}$/u
const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u

export function isAllowedTransferUrl(urlValue, { mode = 'production', loopbackOrigin = null } = {}) {
  let parsed
  try {
    parsed = new URL(urlValue)
  } catch {
    return null
  }
  if (parsed.username !== '' || parsed.password !== '') return null
  if (mode === 'loopback') {
    if (!loopbackOrigin || parsed.protocol !== 'http:' || parsed.origin !== loopbackOrigin) return null
    return parsed
  }
  if (parsed.protocol !== 'https:' || parsed.port !== '' || !PRODUCTION_ALLOWED_HOSTS.has(parsed.hostname))
    return null
  return parsed
}

function validateReleaseUrl(value, tag, { mode, loopbackOrigin }) {
  if (typeof value !== 'string' || value.length === 0) return false
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.username !== '' || parsed.password !== '') return false
  if (
    mode === 'loopback' &&
    loopbackOrigin &&
    parsed.protocol === 'http:' &&
    parsed.origin === loopbackOrigin
  ) {
    return true
  }
  return parsed.href === `${PRODUCTION_REPO_BASE}/releases/tag/${tag}`
}

function validateAssetUrl(value, tag, filename, { mode, loopbackOrigin }) {
  if (typeof value !== 'string' || value.length === 0) return false
  if (mode === 'loopback') {
    const parsed = isAllowedTransferUrl(value, { mode, loopbackOrigin })
    return Boolean(parsed?.pathname.endsWith(`/${filename}`))
  }
  return value === `${PRODUCTION_DOWNLOAD_PREFIX}${tag}/${filename}`
}

function validateNotes(notes) {
  if (!notes || typeof notes !== 'object' || Array.isArray(notes)) return null
  const en = notes.en
  const zhCn = notes['zh-CN']
  if (!Array.isArray(en) || !Array.isArray(zhCn)) return null
  if (en.length > 50 || zhCn.length > 50) return null
  if (en.some((item) => typeof item !== 'string' || item.length > 500)) return null
  if (zhCn.some((item) => typeof item !== 'string' || item.length > 500)) return null
  return { en: [...en], 'zh-CN': [...zhCn] }
}

function validateAssets(assets, tag, context) {
  if (!assets || typeof assets !== 'object' || Array.isArray(assets)) {
    return { ok: false, message: 'Manifest assets map is invalid.' }
  }
  const validated = {}
  for (const [platformKey, asset] of Object.entries(assets)) {
    if (!Object.hasOwn(PLATFORM_FORMATS, platformKey)) {
      return { ok: false, message: `Manifest contains unsupported platform "${platformKey}".` }
    }
    if (!asset || typeof asset !== 'object' || Array.isArray(asset)) {
      return { ok: false, message: `Manifest asset "${platformKey}" is invalid.` }
    }
    const { filename, url, sha256, size, format } = asset
    if (
      typeof filename !== 'string' ||
      !SAFE_FILENAME.test(filename) ||
      filename === '.' ||
      filename === '..' ||
      filename.includes('..')
    ) {
      return { ok: false, message: `Manifest asset filename for "${platformKey}" is invalid.` }
    }
    if (format !== PLATFORM_FORMATS[platformKey]) {
      return { ok: false, message: `Manifest asset format for "${platformKey}" is invalid.` }
    }
    if (typeof sha256 !== 'string' || !HEX_64.test(sha256)) {
      return { ok: false, message: `Manifest asset sha256 for "${platformKey}" is invalid.` }
    }
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > MAX_ASSET_BYTES) {
      return { ok: false, message: `Manifest asset size for "${platformKey}" is out of range.` }
    }
    if (!validateAssetUrl(url, tag, filename, context)) {
      return { ok: false, message: `Manifest asset URL for "${platformKey}" is not trusted.` }
    }
    validated[platformKey] = { filename, url, sha256, size, format }
  }
  return { ok: true, assets: validated }
}

export function verifyAndParseManifest(
  rawText,
  { publicKeys = DESKTOP_UPDATE_PUBLIC_KEYS, mode = 'production', loopbackOrigin = null } = {},
) {
  if (typeof rawText !== 'string' || rawText.length === 0) {
    return { ok: false, code: 'invalid-manifest', message: 'Update manifest is empty.' }
  }
  if (Buffer.byteLength(rawText, 'utf8') > MAX_MANIFEST_BYTES) {
    return { ok: false, code: 'manifest-too-large', message: 'Update manifest exceeds maximum size.' }
  }
  let envelope
  try {
    envelope = JSON.parse(rawText)
  } catch {
    return { ok: false, code: 'invalid-manifest', message: 'Update manifest is not valid JSON.' }
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, code: 'invalid-manifest', message: 'Update manifest envelope is invalid.' }
  }
  if (envelope.schemaVersion !== 1) {
    return { ok: false, code: 'unsupported-schema', message: 'Unsupported update manifest envelope schema.' }
  }
  if (
    typeof envelope.keyId !== 'string' ||
    envelope.keyId.length === 0 ||
    typeof envelope.payload !== 'string' ||
    envelope.payload.length === 0 ||
    typeof envelope.signature !== 'string' ||
    envelope.signature.length === 0 ||
    !STRICT_BASE64.test(envelope.signature)
  ) {
    return { ok: false, code: 'invalid-manifest', message: 'Update manifest envelope fields are invalid.' }
  }

  const keyResult = resolvePublicKey(envelope.keyId, publicKeys)
  if (!keyResult.ok) return keyResult

  const signatureBytes = Buffer.from(envelope.signature, 'base64')
  if (signatureBytes.length !== 64) {
    return { ok: false, code: 'invalid-signature', message: 'Update manifest signature length is invalid.' }
  }
  const payloadBytes = Buffer.from(envelope.payload, 'utf8')
  const verified = verify(null, payloadBytes, keyResult.key, signatureBytes)
  if (!verified) {
    return { ok: false, code: 'invalid-signature', message: 'Update manifest signature verification failed.' }
  }

  let payload
  try {
    payload = JSON.parse(envelope.payload)
  } catch {
    return { ok: false, code: 'invalid-payload', message: 'Update manifest payload is not valid JSON.' }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, code: 'invalid-payload', message: 'Update manifest payload is invalid.' }
  }
  if (payload.schemaVersion !== 1 || payload.channel !== 'latest') {
    return {
      ok: false,
      code: 'invalid-payload',
      message: 'Update manifest payload schema or channel is unsupported.',
    }
  }
  if (!isStrictSemver(payload.version)) {
    return {
      ok: false,
      code: 'invalid-payload',
      message: 'Update manifest version is not strict 3-part SemVer.',
    }
  }
  const expectedTag = `desktop-v${payload.version}`
  if (payload.tag !== expectedTag) {
    return { ok: false, code: 'invalid-payload', message: 'Update manifest tag does not match version.' }
  }
  if (typeof payload.commit !== 'string' || !HEX_40.test(payload.commit)) {
    return { ok: false, code: 'invalid-payload', message: 'Update manifest commit SHA is invalid.' }
  }
  if (typeof payload.publishedAt !== 'string' || Number.isNaN(Date.parse(payload.publishedAt))) {
    return {
      ok: false,
      code: 'invalid-payload',
      message: 'Update manifest publishedAt timestamp is invalid.',
    }
  }
  if (!isStrictSemver(payload.minSupportedVersion)) {
    return { ok: false, code: 'invalid-payload', message: 'Update manifest minSupportedVersion is invalid.' }
  }
  const context = { mode, loopbackOrigin }
  if (!validateReleaseUrl(payload.releaseUrl, expectedTag, context)) {
    return { ok: false, code: 'invalid-payload', message: 'Update manifest releaseUrl is not trusted.' }
  }
  const notes = validateNotes(payload.notes)
  if (!notes) {
    return { ok: false, code: 'invalid-payload', message: 'Update manifest notes are invalid.' }
  }
  const assetsResult = validateAssets(payload.assets, expectedTag, context)
  if (!assetsResult.ok) {
    return { ok: false, code: 'invalid-payload', message: assetsResult.message }
  }

  return {
    ok: true,
    keyId: envelope.keyId,
    payload: {
      schemaVersion: 1,
      channel: 'latest',
      version: payload.version,
      tag: payload.tag,
      commit: payload.commit,
      publishedAt: payload.publishedAt,
      minSupportedVersion: payload.minSupportedVersion,
      releaseUrl: payload.releaseUrl,
      notes,
      assets: assetsResult.assets,
    },
  }
}

export async function fetchWithValidatedRedirects(
  initialUrl,
  { mode = 'production', loopbackOrigin = null, signal, fetchImpl = fetch } = {},
) {
  let currentUrl = initialUrl
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const allowed = isAllowedTransferUrl(currentUrl, { mode, loopbackOrigin })
    if (!allowed) {
      return {
        ok: false,
        code: 'untrusted-url',
        message: `Refused update request to untrusted URL: ${currentUrl}`,
      }
    }
    let response
    try {
      response = await fetchImpl(allowed.href, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          Accept: 'application/json, application/octet-stream',
        },
      })
    } catch (error) {
      if (signal?.aborted) {
        return { ok: false, code: 'aborted', message: 'Update request was cancelled.' }
      }
      return {
        ok: false,
        code: 'network-error',
        message: error instanceof Error && error.message ? error.message : 'Network request failed.',
      }
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location')
      try {
        await response.body?.cancel?.()
      } catch {
        // Ignore stream cancellation failures during redirects.
      }
      if (!location) {
        return { ok: false, code: 'invalid-redirect', message: 'Redirect response lacked a Location header.' }
      }
      if (redirects === MAX_REDIRECTS) {
        return { ok: false, code: 'too-many-redirects', message: 'Update request exceeded redirect limit.' }
      }
      try {
        currentUrl = new URL(location, allowed).href
      } catch {
        return { ok: false, code: 'invalid-redirect', message: 'Redirect Location header is invalid.' }
      }
      continue
    }

    if (response.status < 200 || response.status >= 300) {
      try {
        await response.body?.cancel?.()
      } catch {
        // Ignore stream cancellation failures on non-2xx responses.
      }
      return {
        ok: false,
        code: 'http-error',
        message: `Update server returned HTTP ${response.status}.`,
      }
    }

    return { ok: true, response, url: allowed.href }
  }

  return { ok: false, code: 'too-many-redirects', message: 'Update request exceeded redirect limit.' }
}

async function readBoundedText(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { ok: false, code: 'manifest-too-large', message: 'Update manifest exceeds maximum size.' }
    }
    return { ok: true, text }
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.from(value)
      total += chunk.length
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, code: 'manifest-too-large', message: 'Update manifest exceeds maximum size.' }
      }
      chunks.push(chunk)
    }
    return { ok: true, text: Buffer.concat(chunks, total).toString('utf8') }
  } finally {
    reader.releaseLock()
  }
}

export async function fetchManifest({
  feedUrl,
  publicKeys = DESKTOP_UPDATE_PUBLIC_KEYS,
  mode = 'production',
  loopbackOrigin = null,
  fetchImpl = fetch,
  timeoutMs = 15_000,
} = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const fetched = await fetchWithValidatedRedirects(feedUrl, {
      mode,
      loopbackOrigin,
      signal: controller.signal,
      fetchImpl,
    })
    if (!fetched.ok) {
      if (fetched.code === 'aborted') {
        return { ok: false, code: 'timeout', message: 'Timed out while checking for updates.' }
      }
      return fetched
    }
    const body = await readBoundedText(fetched.response, MAX_MANIFEST_BYTES)
    if (!body.ok) return body
    return verifyAndParseManifest(body.text, { publicKeys, mode, loopbackOrigin })
  } finally {
    clearTimeout(timer)
  }
}
