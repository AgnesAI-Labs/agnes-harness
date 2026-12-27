import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const BUNDLE_SCHEMA_VERSION = 1
export const DEFAULT_ENV_NAME = 'AGH_MACOS_LOCAL_SIGNING_BUNDLE'
export const DEFAULT_VALIDITY_DAYS = 1825
export const DEFAULT_WARN_DAYS = 90
export const DESKTOP_BUNDLE_ID = 'com.agnesai.harness.desktop'

const CERTIFICATE_SUBJECT = '/CN=Agnes Harness Local Desktop'
const CODE_SIGNING_EKU_OID = '1.3.6.1.5.5.7.3.3'
const FINGERPRINT_RE = /^[A-F0-9]{40}$/u
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/u
const MS_PER_DAY = 86_400_000
const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)))

export const SIGNING_FILES = Object.freeze([
  Object.freeze({ name: 'code.pem', mode: 0o600, role: 'rsa-private-key' }),
  Object.freeze({ name: 'cert.pem', mode: 0o644, role: 'x509-certificate' }),
  Object.freeze({ name: 'manifest.pem', mode: 0o600, role: 'ed25519-private-key' }),
  Object.freeze({ name: 'manifest.pub', mode: 0o644, role: 'ed25519-public-key' }),
])

const EXPECTED_FILE_NAMES = SIGNING_FILES.map((entry) => entry.name).sort()

function lstatOrNull(targetPath) {
  try {
    return lstatSync(targetPath)
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return null
    throw error
  }
}

function isWithinDirectory(parent, child) {
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`
  return child === parent || child.startsWith(prefix)
}

function resolveCanonicalPath(targetPath) {
  const missingSegments = []
  let probe = resolve(targetPath)
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    missingSegments.unshift(probe.slice(parent.endsWith(sep) ? parent.length : parent.length + 1))
    probe = parent
  }
  const existingBase = existsSync(probe) ? realpathSync(probe) : probe
  return resolve(existingBase, ...missingSegments)
}

export function assertSafeExternalPath(
  targetPath,
  { repoRoot = DEFAULT_REPO_ROOT, kind = 'directory' } = {},
) {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    throw new Error(`Target ${kind} path is required.`)
  }
  if (!isAbsolute(targetPath)) {
    throw new Error(`Target ${kind} path must be absolute.`)
  }
  const resolvedTarget = resolve(targetPath)
  const existing = lstatOrNull(resolvedTarget)
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Target ${kind} path must not be a symlink.`)
    }
    if (kind === 'directory' && !existing.isDirectory()) {
      throw new Error(`Target directory path already exists and is not a directory.`)
    }
    if (kind === 'file' && !existing.isFile()) {
      throw new Error(`Target file path already exists and is not a regular file.`)
    }
  }
  const resolvedRoot = resolve(repoRoot)
  const canonicalRoot = existsSync(resolvedRoot) ? realpathSync(resolvedRoot) : resolvedRoot
  const canonicalTarget = resolveCanonicalPath(resolvedTarget)
  if (isWithinDirectory(canonicalRoot, canonicalTarget) || isWithinDirectory(resolvedRoot, resolvedTarget)) {
    throw new Error(`Target ${kind} path must be outside the repository root.`)
  }
  return canonicalTarget
}

function resolveOpenSslBinary(platform) {
  const host = platform ?? process.platform // guards-allow-platform: macOS Homebrew openssl@3 lookup.
  if (host === 'darwin') {
    try {
      const prefix = execFileSync('brew', ['--prefix', 'openssl@3'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      const candidate = join(prefix, 'bin', 'openssl')
      if (prefix && existsSync(candidate)) return candidate
    } catch {}
    for (const candidate of [
      '/opt/homebrew/opt/openssl@3/bin/openssl',
      '/usr/local/opt/openssl@3/bin/openssl',
    ]) {
      if (existsSync(candidate)) return candidate
    }
  }
  return 'openssl'
}

function assertWarnDays(warnDays) {
  if (!Number.isInteger(warnDays) || warnDays < 0) {
    throw new Error(`Invalid warnDays "${String(warnDays)}". Expected a non-negative integer.`)
  }
}

export function validateSigningFiles(files, { now = new Date(), warnDays = DEFAULT_WARN_DAYS } = {}) {
  assertWarnDays(warnDays)
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    throw new Error('Signing bundle "files" must be an object.')
  }
  const actualNames = Object.keys(files).sort()
  if (
    actualNames.length !== EXPECTED_FILE_NAMES.length ||
    actualNames.some((name, index) => name !== EXPECTED_FILE_NAMES[index])
  ) {
    const missing = EXPECTED_FILE_NAMES.filter((name) => !Object.hasOwn(files, name))
    const extra = actualNames.filter((name) => !EXPECTED_FILE_NAMES.includes(name))
    const parts = []
    if (missing.length > 0) parts.push(`missing: ${missing.join(', ')}`)
    if (extra.length > 0) parts.push(`unexpected: ${extra.join(', ')}`)
    throw new Error(`Signing bundle file set mismatch (${parts.join('; ')}).`)
  }

  const normalizedFiles = {}
  for (const entry of SIGNING_FILES) {
    const value = files[entry.name]
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`Signing bundle file "${entry.name}" must be a non-empty string.`)
    }
    normalizedFiles[entry.name] = value
  }

  let rsaPrivateKey
  try {
    rsaPrivateKey = createPrivateKey({ key: normalizedFiles['code.pem'], format: 'pem' })
  } catch {
    throw new Error('Invalid RSA private key in code.pem.')
  }
  if (rsaPrivateKey.type !== 'private' || rsaPrivateKey.asymmetricKeyType !== 'rsa') {
    throw new Error('code.pem must be an RSA private key.')
  }
  const rsaBits = rsaPrivateKey.asymmetricKeyDetails?.modulusLength
  if (!rsaBits || rsaBits < 2048) {
    throw new Error('code.pem RSA private key must be at least 2048 bits.')
  }

  let cert
  try {
    cert = new X509Certificate(normalizedFiles['cert.pem'])
  } catch {
    throw new Error('Invalid X.509 certificate in cert.pem.')
  }

  const rsaPublicDer = Buffer.from(createPublicKey(rsaPrivateKey).export({ type: 'spki', format: 'der' }))
  const certPublicDer = Buffer.from(cert.publicKey.export({ type: 'spki', format: 'der' }))
  if (!rsaPublicDer.equals(certPublicDer)) {
    throw new Error('RSA private key (code.pem) does not match X.509 certificate (cert.pem).')
  }
  if (cert.ca) {
    throw new Error('Certificate in cert.pem must not be a CA certificate.')
  }

  if (!Array.isArray(cert.keyUsage) || !cert.keyUsage.includes(CODE_SIGNING_EKU_OID)) {
    throw new Error('Certificate in cert.pem does not include the codeSigning extended key usage.')
  }

  const validFromDate = cert.validFromDate ?? new Date(cert.validFrom)
  const validToDate = cert.validToDate ?? new Date(cert.validTo)
  const nowDate = now instanceof Date ? now : new Date(now)
  if (
    Number.isNaN(validFromDate.getTime()) ||
    Number.isNaN(validToDate.getTime()) ||
    Number.isNaN(nowDate.getTime())
  ) {
    throw new Error('Certificate validity dates are invalid.')
  }
  if (nowDate.getTime() < validFromDate.getTime()) {
    throw new Error(`Certificate in cert.pem is not yet valid (validFrom=${validFromDate.toISOString()}).`)
  }
  if (nowDate.getTime() > validToDate.getTime()) {
    throw new Error(`Certificate in cert.pem has expired (validTo=${validToDate.toISOString()}).`)
  }
  const daysRemaining = Math.floor((validToDate.getTime() - nowDate.getTime()) / MS_PER_DAY)

  let manifestPrivateKey
  try {
    manifestPrivateKey = createPrivateKey({ key: normalizedFiles['manifest.pem'], format: 'pem' })
  } catch {
    throw new Error('Invalid Ed25519 private key in manifest.pem.')
  }
  if (manifestPrivateKey.type !== 'private' || manifestPrivateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('manifest.pem must be an Ed25519 private key.')
  }

  let manifestPublicKey
  try {
    manifestPublicKey = createPublicKey({ key: normalizedFiles['manifest.pub'], format: 'pem' })
  } catch {
    throw new Error('Invalid Ed25519 public key in manifest.pub.')
  }
  if (manifestPublicKey.type !== 'public' || manifestPublicKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('manifest.pub must be an Ed25519 public key.')
  }

  const derivedManifestPubDer = Buffer.from(
    createPublicKey(manifestPrivateKey).export({ type: 'spki', format: 'der' }),
  )
  const actualManifestPubDer = Buffer.from(manifestPublicKey.export({ type: 'spki', format: 'der' }))
  if (!derivedManifestPubDer.equals(actualManifestPubDer)) {
    throw new Error('Ed25519 private key (manifest.pem) does not match public key (manifest.pub).')
  }

  const fingerprint = cert.fingerprint.replaceAll(':', '').toUpperCase()
  if (!FINGERPRINT_RE.test(fingerprint)) {
    throw new Error('Certificate SHA-1 fingerprint is invalid.')
  }
  const manifestPublicKeySha256 = createHash('sha256').update(actualManifestPubDer).digest('hex')
  const subject = cert.subject.replaceAll('\n', ', ')

  return {
    files: normalizedFiles,
    meta: {
      fingerprint,
      subject,
      validFrom: validFromDate.toISOString(),
      validTo: validToDate.toISOString(),
      daysRemaining,
      expiringSoon: daysRemaining < warnDays,
      manifestPublicKeySha256,
    },
  }
}

export function encodeSigningBundle(files, options = {}) {
  const { files: normalizedFiles, meta } = validateSigningFiles(files, options)
  const payload = JSON.stringify({
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    files: normalizedFiles,
  })
  return {
    bundleBase64: Buffer.from(payload, 'utf8').toString('base64'),
    meta,
  }
}

export function parseSigningBundle(rawBase64, options = {}) {
  assertWarnDays(options.warnDays ?? DEFAULT_WARN_DAYS)
  if (typeof rawBase64 !== 'string') {
    throw new Error('Signing bundle value must be a non-empty base64 string.')
  }
  const trimmed = rawBase64.trim()
  if (trimmed.length === 0) {
    throw new Error('Signing bundle value is empty.')
  }
  if (trimmed.length % 4 !== 0 || !BASE64_RE.test(trimmed)) {
    throw new Error('Signing bundle is not valid single-line base64.')
  }
  const decoded = Buffer.from(trimmed, 'base64')
  if (decoded.toString('base64') !== trimmed) {
    throw new Error('Signing bundle is not canonical base64.')
  }

  let parsed
  try {
    parsed = JSON.parse(decoded.toString('utf8'))
  } catch {
    throw new Error('Signing bundle payload is not valid UTF-8 JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Signing bundle payload must be a JSON object.')
  }
  if (parsed.schemaVersion !== BUNDLE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported signing bundle schemaVersion "${String(parsed.schemaVersion)}". Expected ${BUNDLE_SCHEMA_VERSION}.`,
    )
  }

  const { files, meta } = validateSigningFiles(parsed.files, options)
  return {
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    files,
    meta,
  }
}

function readSigningDirectory(dir) {
  if (typeof dir !== 'string' || dir.trim().length === 0) {
    throw new Error('Source signing directory is required.')
  }
  if (!isAbsolute(dir)) {
    throw new Error('Source signing directory must be absolute.')
  }
  const resolvedDir = resolve(dir)
  const dirStat = lstatOrNull(resolvedDir)
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error('Source signing directory must be an existing non-symlink directory.')
  }
  const files = {}
  for (const entry of SIGNING_FILES) {
    const filePath = join(resolvedDir, entry.name)
    const fileStat = lstatOrNull(filePath)
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new Error(`Missing or invalid signing file "${entry.name}" in source directory.`)
    }
    files[entry.name] = readFileSync(filePath, 'utf8')
  }
  return files
}

export function generateLocalSigningKeys({
  outDir,
  days = DEFAULT_VALIDITY_DAYS,
  repoRoot = DEFAULT_REPO_ROOT,
  now,
  warnDays = DEFAULT_WARN_DAYS,
} = {}) {
  assertWarnDays(warnDays)
  if (!Number.isInteger(days) || days < 1 || days > 36500) {
    throw new Error(
      `Invalid certificate validity days "${String(days)}". Expected an integer from 1 to 36500.`,
    )
  }
  const targetDir = assertSafeExternalPath(outDir, { repoRoot, kind: 'directory' })
  if (existsSync(targetDir)) {
    for (const entry of SIGNING_FILES) {
      if (lstatOrNull(join(targetDir, entry.name))) {
        throw new Error(`Refusing to overwrite existing signing file "${entry.name}".`)
      }
    }
  }
  mkdirSync(targetDir, { recursive: true, mode: 0o700 })
  chmodSync(targetDir, 0o700)

  const openssl = resolveOpenSslBinary()
  const runOpenSsl = (args, label) => {
    try {
      execFileSync(openssl, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      throw new Error(`OpenSSL failed while generating ${label}.`)
    }
  }

  const codePath = join(targetDir, 'code.pem')
  const certPath = join(targetDir, 'cert.pem')
  const manifestKeyPath = join(targetDir, 'manifest.pem')
  const manifestPubPath = join(targetDir, 'manifest.pub')

  runOpenSsl(
    [
      'req',
      '-new',
      '-newkey',
      'rsa:3072',
      '-nodes',
      '-x509',
      '-days',
      String(days),
      '-subj',
      CERTIFICATE_SUBJECT,
      '-addext',
      'basicConstraints=critical,CA:false',
      '-addext',
      'keyUsage=critical,digitalSignature',
      '-addext',
      'extendedKeyUsage=critical,codeSigning',
      '-keyout',
      codePath,
      '-out',
      certPath,
    ],
    'RSA code-signing key and certificate',
  )
  runOpenSsl(['genpkey', '-algorithm', 'ED25519', '-out', manifestKeyPath], 'Ed25519 manifest private key')
  runOpenSsl(
    ['pkey', '-in', manifestKeyPath, '-pubout', '-out', manifestPubPath],
    'Ed25519 manifest public key',
  )

  for (const entry of SIGNING_FILES) {
    chmodSync(join(targetDir, entry.name), entry.mode)
  }

  const files = readSigningDirectory(targetDir)
  const { meta } = validateSigningFiles(files, { now: now ?? new Date(), warnDays })
  return { outDir: realpathSync(targetDir), ...meta }
}

export function packLocalSigningKeys({
  dir,
  outFile,
  repoRoot = DEFAULT_REPO_ROOT,
  now = new Date(),
  warnDays = DEFAULT_WARN_DAYS,
} = {}) {
  assertWarnDays(warnDays)
  const targetFile = assertSafeExternalPath(outFile, { repoRoot, kind: 'file' })
  const files = readSigningDirectory(dir)
  const { bundleBase64, meta } = encodeSigningBundle(files, { now, warnDays })
  mkdirSync(dirname(targetFile), { recursive: true })
  try {
    writeFileSync(targetFile, `${bundleBase64}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'EEXIST') {
      throw new Error('Refusing to overwrite existing bundle file at target path.')
    }
    throw error
  }
  chmodSync(targetFile, 0o600)
  return { outFile: realpathSync(targetFile), ...meta }
}

export function validateSigningEnv({
  env = process.env,
  envName = DEFAULT_ENV_NAME,
  now = new Date(),
  warnDays = DEFAULT_WARN_DAYS,
} = {}) {
  assertWarnDays(warnDays)
  const raw = env[envName]
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`Missing required environment variable ${envName}.`)
  }
  const { meta } = parseSigningBundle(raw, { now, warnDays })
  return meta
}

export function restoreLocalSigningKeys({
  outDir,
  env = process.env,
  envName = DEFAULT_ENV_NAME,
  repoRoot = DEFAULT_REPO_ROOT,
  now = new Date(),
  warnDays = DEFAULT_WARN_DAYS,
} = {}) {
  assertWarnDays(warnDays)
  const targetDir = assertSafeExternalPath(outDir, { repoRoot, kind: 'directory' })
  const raw = env[envName]
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`Missing required environment variable ${envName}.`)
  }
  const { files, meta } = parseSigningBundle(raw, { now, warnDays })
  mkdirSync(targetDir, { recursive: true, mode: 0o700 })
  chmodSync(targetDir, 0o700)
  for (const entry of SIGNING_FILES) {
    const filePath = join(targetDir, entry.name)
    const existing = lstatOrNull(filePath)
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new Error(`Refusing to overwrite non-regular path "${entry.name}" in target directory.`)
    }
    writeFileSync(filePath, files[entry.name], { encoding: 'utf8', mode: entry.mode })
    chmodSync(filePath, entry.mode)
  }
  return { outDir: realpathSync(targetDir), ...meta }
}

export function verifySignedAppBundle({
  appPath,
  expectedFingerprint,
  skipCodesign = false,
  bundleId = DESKTOP_BUNDLE_ID,
  platform = process.platform, // guards-allow-platform: codesign verification runs on macOS.
  execFileSyncImpl = execFileSync,
} = {}) {
  if (typeof appPath !== 'string' || appPath.trim().length === 0) {
    throw new Error('Missing required --app path.')
  }
  if (typeof expectedFingerprint !== 'string' || !FINGERPRINT_RE.test(expectedFingerprint)) {
    throw new Error('Expected --expected-fingerprint to be a 40-character uppercase hex SHA-1 fingerprint.')
  }
  const resolvedAppPath = resolve(appPath)
  const runtimePath = join(resolvedAppPath, 'Contents', 'Resources', 'runtime', 'desktop-runtime.json')
  if (!existsSync(runtimePath)) {
    throw new Error(`desktop-runtime.json not found at ${runtimePath}.`)
  }
  let runtime
  try {
    runtime = JSON.parse(readFileSync(runtimePath, 'utf8'))
  } catch {
    throw new Error(`Failed to parse ${runtimePath}.`)
  }
  if (runtime?.macCua?.channel !== 'local') {
    throw new Error(`Expected macCua.channel to be "local", got "${String(runtime?.macCua?.channel)}".`)
  }
  if (runtime?.macCua?.certificate !== expectedFingerprint) {
    throw new Error(
      `macCua.certificate "${String(runtime?.macCua?.certificate)}" does not match expected fingerprint "${expectedFingerprint}".`,
    )
  }
  if (!skipCodesign) {
    if (platform !== 'darwin') {
      throw new Error(
        'codesign verification requires macOS; pass --skip-codesign to check runtime metadata only.',
      )
    }
    const requirement = `=identifier "${bundleId}" and certificate leaf = H"${expectedFingerprint}"`
    execFileSyncImpl(
      '/usr/bin/codesign',
      ['--verify', '--strict', '--deep', '-R', requirement, resolvedAppPath],
      {
        stdio: 'pipe',
      },
    )
  }
  return {
    ok: true,
    channel: 'local',
    fingerprint: expectedFingerprint,
    appPath: resolvedAppPath,
  }
}

function parseNonNegativeInt(flag, value) {
  if (!/^\d+$/u.test(value)) {
    throw new Error(`Invalid value for ${flag}: expected a non-negative integer.`)
  }
  return Number(value)
}

export function parseCliArgs(argv) {
  const options = {
    command: null,
    outDir: null,
    dir: null,
    outFile: null,
    days: DEFAULT_VALIDITY_DAYS,
    warnDays: DEFAULT_WARN_DAYS,
    envName: DEFAULT_ENV_NAME,
    appPath: null,
    expectedFingerprint: null,
    skipCodesign: false,
    json: false,
  }
  const setCommand = (name) => {
    if (options.command) {
      throw new Error(`Multiple commands specified: --${options.command} and --${name}.`)
    }
    options.command = name
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (index >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[index]
    }
    if (arg === '--generate') setCommand('generate')
    else if (arg === '--pack') setCommand('pack')
    else if (arg === '--validate-env') setCommand('validate-env')
    else if (arg === '--restore') setCommand('restore')
    else if (arg === '--verify-bundle') setCommand('verify-bundle')
    else if (arg === '--out-dir') options.outDir = next()
    else if (arg === '--dir') options.dir = next()
    else if (arg === '--out-file') options.outFile = next()
    else if (arg === '--days') options.days = parseNonNegativeInt(arg, next())
    else if (arg === '--warn-days') options.warnDays = parseNonNegativeInt(arg, next())
    else if (arg === '--env-name') options.envName = next()
    else if (arg === '--app') options.appPath = next()
    else if (arg === '--expected-fingerprint') options.expectedFingerprint = next()
    else if (arg === '--skip-codesign') options.skipCodesign = true
    else if (arg === '--json') options.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!options.command) {
    throw new Error('Specify one command: --generate, --pack, --validate-env, --restore, or --verify-bundle.')
  }
  return options
}

function emitExpiryWarning(meta) {
  if (meta?.expiringSoon) {
    process.stderr.write(
      `Warning: macOS signing certificate ${meta.fingerprint} expires in ${meta.daysRemaining} day(s) (${meta.validTo}).\n`,
    )
  }
}

function formatSummary(command, result) {
  if (command === 'verify-bundle') {
    return `Verified ${result.appPath} (channel=${result.channel}, fingerprint=${result.fingerprint})\n`
  }
  const location = result.outFile
    ? ` outFile=${result.outFile}`
    : result.outDir
      ? ` outDir=${result.outDir}`
      : ''
  return `fingerprint=${result.fingerprint} validTo=${result.validTo} daysRemaining=${result.daysRemaining}${location}\n`
}

const isDirectEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectEntry) {
  try {
    const options = parseCliArgs(process.argv.slice(2))
    let result
    if (options.command === 'generate') {
      result = generateLocalSigningKeys({
        outDir: options.outDir,
        days: options.days,
        warnDays: options.warnDays,
      })
    } else if (options.command === 'pack') {
      result = packLocalSigningKeys({
        dir: options.dir,
        outFile: options.outFile,
        warnDays: options.warnDays,
      })
    } else if (options.command === 'validate-env') {
      result = validateSigningEnv({
        envName: options.envName,
        warnDays: options.warnDays,
      })
    } else if (options.command === 'restore') {
      result = restoreLocalSigningKeys({
        outDir: options.outDir,
        envName: options.envName,
        warnDays: options.warnDays,
      })
    } else if (options.command === 'verify-bundle') {
      result = verifySignedAppBundle({
        appPath: options.appPath,
        expectedFingerprint: options.expectedFingerprint,
        skipCodesign: options.skipCodesign,
      })
    }
    emitExpiryWarning(result)
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`)
    } else {
      process.stdout.write(formatSummary(options.command, result))
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
