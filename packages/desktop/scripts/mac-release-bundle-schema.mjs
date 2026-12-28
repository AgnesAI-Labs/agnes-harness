import { createHash, createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto'

export const RELEASE_BUNDLE_SCHEMA_VERSION = 1
export const DEFAULT_RELEASE_ENV_NAME = 'AGH_MACOS_RELEASE_SIGNING_BUNDLE'
export const DEFAULT_WARN_DAYS = 90
export const DESKTOP_BUNDLE_ID = 'com.agnesai.harness.desktop'

export const DEVELOPER_ID_RE = /^Developer ID Application: [^\r\n]+ \([A-Z0-9]{10}\)$/u
export const TEAM_ID_RE = /^[A-Z0-9]{10}$/u
export const FINGERPRINT_RE = /^[A-F0-9]{40}$/u

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const KEY_ID_RE = /^[A-Za-z0-9]{4,32}$/u
const EMAIL_LIKE_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u
const CODE_SIGNING_EKU_OID = '1.3.6.1.5.5.7.3.3'
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/u
const MS_PER_DAY = 86_400_000

const ALLOWED_TOP_LEVEL_KEYS = [
  'certPem',
  'identity',
  'manifestKeyPem',
  'manifestPubPem',
  'notary',
  'p12Base64',
  'p12Password',
  'schemaVersion',
  'teamId',
]
const ALLOWED_API_KEY_KEYS = ['issuerId', 'keyId', 'mode', 'privateKeyPem']
const ALLOWED_APPLE_ID_KEYS = ['appleId', 'mode', 'password']

export function assertWarnDays(warnDays) {
  if (!Number.isInteger(warnDays) || warnDays < 0) {
    throw new Error(`Invalid warnDays "${String(warnDays)}". Expected a non-negative integer.`)
  }
}

function assertExactKeys(obj, expectedKeys, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(`${label} must be a JSON object.`)
  }
  const actual = Object.keys(obj).sort()
  if (actual.length === expectedKeys.length && actual.every((k, i) => k === expectedKeys[i])) return
  const missing = expectedKeys.filter((key) => !Object.hasOwn(obj, key))
  const extra = actual.filter((key) => !expectedKeys.includes(key))
  const parts = [
    ...(missing.length > 0 ? [`missing: ${missing.join(', ')}`] : []),
    ...(extra.length > 0 ? [`unexpected: ${extra.join(', ')}`] : []),
  ]
  throw new Error(`${label} key set mismatch (${parts.join('; ')}).`)
}

function assertCanonicalBase64(raw, label) {
  if (typeof raw !== 'string') throw new Error(`${label} must be a non-empty base64 string.`)
  const trimmed = raw.trim()
  if (trimmed.length === 0) throw new Error(`${label} is empty.`)
  if (trimmed.length % 4 !== 0 || !BASE64_RE.test(trimmed)) {
    throw new Error(`${label} is not valid single-line base64.`)
  }
  const decoded = Buffer.from(trimmed, 'base64')
  if (decoded.length === 0 || decoded.toString('base64') !== trimmed) {
    throw new Error(`${label} is not canonical base64.`)
  }
  return { trimmed, decoded }
}

function unescapeRfc2253Value(raw) {
  const bytes = []
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      if (i + 2 < raw.length && /^[0-9a-fA-F]{2}$/u.test(raw.slice(i + 1, i + 3))) {
        bytes.push(Number.parseInt(raw.slice(i + 1, i + 3), 16))
        i += 2
        continue
      }
      bytes.push(...Buffer.from(raw[i + 1], 'utf8'))
      i += 1
      continue
    }
    bytes.push(...Buffer.from(raw[i], 'utf8'))
  }
  return Buffer.from(bytes).toString('utf8')
}

export function parseCertificateSubject(subject) {
  if (typeof subject !== 'string' || subject.trim().length === 0) {
    return { cn: null, ou: null, entries: {} }
  }
  const entries = {}
  for (const rawLine of subject.split(/\r?\n/u)) {
    const idx = rawLine.indexOf('=')
    if (idx <= 0) continue
    const key = rawLine.slice(0, idx).trim()
    const value = unescapeRfc2253Value(rawLine.slice(idx + 1).trim())
    if (!key) continue
    if (!Object.hasOwn(entries, key)) entries[key] = []
    entries[key].push(value)
  }
  return { cn: entries.CN?.[0] ?? null, ou: entries.OU?.[0] ?? null, entries }
}

function validateNotaryCredentials(notary) {
  if (!notary || typeof notary !== 'object' || Array.isArray(notary)) {
    throw new Error('Release bundle "notary" must be a JSON object.')
  }
  if (notary.mode === 'api-key') {
    assertExactKeys(notary, ALLOWED_API_KEY_KEYS, 'Release bundle notary (api-key)')
    if (typeof notary.keyId !== 'string' || !KEY_ID_RE.test(notary.keyId)) {
      throw new Error('Release bundle notary.keyId must be a valid alphanumeric App Store Connect Key ID.')
    }
    if (typeof notary.issuerId !== 'string' || !UUID_RE.test(notary.issuerId)) {
      throw new Error('Release bundle notary.issuerId must be a valid UUID.')
    }
    if (typeof notary.privateKeyPem !== 'string' || notary.privateKeyPem.trim().length === 0) {
      throw new Error('Release bundle notary.privateKeyPem must be a non-empty PEM string.')
    }
    let notaryKey
    try {
      notaryKey = createPrivateKey({ key: notary.privateKeyPem, format: 'pem' })
    } catch {
      throw new Error('Invalid private key in release bundle notary.privateKeyPem.')
    }
    if (notaryKey.type !== 'private' || notaryKey.asymmetricKeyType !== 'ec') {
      throw new Error('Release bundle notary.privateKeyPem must be an EC private key.')
    }
    return { mode: 'api-key', keyId: notary.keyId, issuerId: notary.issuerId }
  }
  if (notary.mode === 'apple-id') {
    assertExactKeys(notary, ALLOWED_APPLE_ID_KEYS, 'Release bundle notary (apple-id)')
    if (
      typeof notary.appleId !== 'string' ||
      notary.appleId.startsWith('-') ||
      !EMAIL_LIKE_RE.test(notary.appleId)
    ) {
      throw new Error('Release bundle notary.appleId must be a valid Apple ID email address.')
    }
    if (
      typeof notary.password !== 'string' ||
      notary.password.length === 0 ||
      notary.password.startsWith('-') ||
      /[\r\n]/u.test(notary.password)
    ) {
      throw new Error(
        'Release bundle notary.password must be a non-empty single-line string not starting with "-".',
      )
    }
    return { mode: 'apple-id', appleId: notary.appleId }
  }
  throw new Error(`Unsupported notary mode "${String(notary.mode)}". Expected "api-key" or "apple-id".`)
}

function validateReleaseCertificate(certPem, { identity, teamId, now, warnDays }) {
  if (typeof certPem !== 'string' || certPem.trim().length === 0) {
    throw new Error('Release bundle certPem must be a non-empty PEM string.')
  }
  let cert
  try {
    cert = new X509Certificate(certPem)
  } catch {
    throw new Error('Invalid X.509 certificate in release bundle certPem.')
  }
  if (cert.ca) throw new Error('Release bundle certPem must not be a CA certificate.')
  if (!Array.isArray(cert.keyUsage) || !cert.keyUsage.includes(CODE_SIGNING_EKU_OID)) {
    throw new Error('Release bundle certPem does not include the codeSigning extended key usage.')
  }
  const subject = parseCertificateSubject(cert.subject)
  if (!subject.cn || !DEVELOPER_ID_RE.test(subject.cn)) {
    throw new Error('Release bundle certPem Subject CN is not a Developer ID Application certificate.')
  }
  if (subject.cn !== identity) {
    throw new Error('Release bundle certPem Subject CN does not match payload.identity.')
  }
  if (subject.ou !== teamId || !subject.cn.endsWith(`(${teamId})`)) {
    throw new Error('Release bundle certPem Subject OU/CN does not match payload.teamId.')
  }

  const validFromDate = cert.validFromDate ?? new Date(cert.validFrom)
  const validToDate = cert.validToDate ?? new Date(cert.validTo)
  const nowDate = now instanceof Date ? now : new Date(now)
  if (
    Number.isNaN(validFromDate.getTime()) ||
    Number.isNaN(validToDate.getTime()) ||
    Number.isNaN(nowDate.getTime())
  ) {
    throw new Error('Release bundle certificate validity dates are invalid.')
  }
  if (nowDate.getTime() < validFromDate.getTime()) {
    throw new Error(`Release certificate is not yet valid (validFrom=${validFromDate.toISOString()}).`)
  }
  if (nowDate.getTime() > validToDate.getTime()) {
    throw new Error(`Release certificate has expired (validTo=${validToDate.toISOString()}).`)
  }
  const daysRemaining = Math.floor((validToDate.getTime() - nowDate.getTime()) / MS_PER_DAY)
  const fingerprint = cert.fingerprint.replaceAll(':', '').toUpperCase()
  if (!FINGERPRINT_RE.test(fingerprint)) {
    throw new Error('Release certificate SHA-1 fingerprint is invalid.')
  }
  return {
    fingerprint,
    validFrom: validFromDate.toISOString(),
    validTo: validToDate.toISOString(),
    daysRemaining,
    expiringSoon: daysRemaining < warnDays,
  }
}

function validateManifestKeypair(manifestKeyPem, manifestPubPem) {
  let manifestPrivateKey
  try {
    manifestPrivateKey = createPrivateKey({ key: manifestKeyPem, format: 'pem' })
  } catch {
    throw new Error('Invalid Ed25519 private key in release bundle manifestKeyPem.')
  }
  if (manifestPrivateKey.type !== 'private' || manifestPrivateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Release bundle manifestKeyPem must be an Ed25519 private key.')
  }
  let manifestPublicKey
  try {
    manifestPublicKey = createPublicKey({ key: manifestPubPem, format: 'pem' })
  } catch {
    throw new Error('Invalid Ed25519 public key in release bundle manifestPubPem.')
  }
  if (manifestPublicKey.type !== 'public' || manifestPublicKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Release bundle manifestPubPem must be an Ed25519 public key.')
  }
  const canonicalPubPem = manifestPublicKey.export({ type: 'spki', format: 'pem' }).toString()
  if (canonicalPubPem !== manifestPubPem) {
    throw new Error('Release bundle manifestPubPem must be canonical LF Ed25519 SPKI PEM.')
  }
  const derivedPubDer = Buffer.from(
    createPublicKey(manifestPrivateKey).export({ type: 'spki', format: 'der' }),
  )
  const actualPubDer = Buffer.from(manifestPublicKey.export({ type: 'spki', format: 'der' }))
  if (!derivedPubDer.equals(actualPubDer)) {
    throw new Error('Release bundle manifestKeyPem does not match manifestPubPem.')
  }
  return createHash('sha256').update(actualPubDer).digest('hex')
}

export function validateReleaseBundlePayload(
  payload,
  { now = new Date(), warnDays = DEFAULT_WARN_DAYS } = {},
) {
  assertWarnDays(warnDays)
  assertExactKeys(payload, ALLOWED_TOP_LEVEL_KEYS, 'Release signing bundle')
  if (payload.schemaVersion !== RELEASE_BUNDLE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported release bundle schemaVersion "${String(payload.schemaVersion)}". Expected ${RELEASE_BUNDLE_SCHEMA_VERSION}.`,
    )
  }
  assertCanonicalBase64(payload.p12Base64, 'Release bundle p12Base64')
  if (
    typeof payload.p12Password !== 'string' ||
    payload.p12Password.length === 0 ||
    /[\r\n]/u.test(payload.p12Password)
  ) {
    throw new Error('Release bundle p12Password must be a non-empty single-line string.')
  }
  if (typeof payload.teamId !== 'string' || !TEAM_ID_RE.test(payload.teamId)) {
    throw new Error('Release bundle teamId must be a 10-character uppercase alphanumeric Apple Team ID.')
  }
  if (
    typeof payload.identity !== 'string' ||
    !DEVELOPER_ID_RE.test(payload.identity) ||
    !payload.identity.endsWith(`(${payload.teamId})`)
  ) {
    throw new Error('Release bundle identity must be a Developer ID Application CN matching teamId.')
  }

  const certMeta = validateReleaseCertificate(payload.certPem, {
    identity: payload.identity,
    teamId: payload.teamId,
    now,
    warnDays,
  })
  const manifestPublicKeySha256 = validateManifestKeypair(payload.manifestKeyPem, payload.manifestPubPem)
  const notaryInfo = validateNotaryCredentials(payload.notary)

  return {
    payload,
    meta: {
      identity: payload.identity,
      teamId: payload.teamId,
      ...certMeta,
      manifestPublicKeySha256,
      notaryMode: notaryInfo.mode,
    },
  }
}

export function encodeReleaseBundle(payload, options = {}) {
  const { meta } = validateReleaseBundlePayload(payload, options)
  return { bundleBase64: Buffer.from(JSON.stringify(payload), 'utf8').toString('base64'), meta }
}

export function validateReleaseBundle(encoded, options = {}) {
  assertWarnDays(options.warnDays ?? DEFAULT_WARN_DAYS)
  const { decoded } = assertCanonicalBase64(encoded, 'Release signing bundle')
  let parsed
  try {
    parsed = JSON.parse(decoded.toString('utf8'))
  } catch {
    throw new Error('Release signing bundle payload is not valid UTF-8 JSON.')
  }
  return validateReleaseBundlePayload(parsed, options)
}
