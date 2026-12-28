import { execFileSync, spawnSync } from 'node:child_process'
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  X509Certificate,
} from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertSafeExternalPath } from './mac-local-signing-keys.mjs'
import {
  assertWarnDays,
  DEFAULT_RELEASE_ENV_NAME,
  DEFAULT_WARN_DAYS,
  DESKTOP_BUNDLE_ID,
  encodeReleaseBundle,
  FINGERPRINT_RE,
  parseCertificateSubject,
  RELEASE_BUNDLE_SCHEMA_VERSION,
  TEAM_ID_RE,
  validateReleaseBundle,
} from './mac-release-bundle-schema.mjs'

export {
  DEFAULT_RELEASE_ENV_NAME,
  DEFAULT_WARN_DAYS,
  DESKTOP_BUNDLE_ID,
  encodeReleaseBundle,
  parseCertificateSubject,
  RELEASE_BUNDLE_SCHEMA_VERSION,
  validateReleaseBundle,
}

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)))

function lstatOrNull(targetPath) {
  try {
    return lstatSync(targetPath)
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return null
    throw error
  }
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

function readExistingExternalFile(filePath, { repoRoot, label, encoding }) {
  const canonical = assertSafeExternalPath(filePath, { repoRoot, kind: 'file' })
  const stat = lstatOrNull(canonical)
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Missing or invalid ${label} file.`)
  }
  return encoding ? readFileSync(canonical, encoding) : readFileSync(canonical)
}

function extractPkcs12Part(openssl, p12Path, p12Password, extraArgs, label) {
  const env = { ...process.env, AGH_P12_PASS: p12Password }
  const run = (args) =>
    execFileSync(openssl, args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    return run(['pkcs12', '-in', p12Path, ...extraArgs, '-passin', 'env:AGH_P12_PASS'])
  } catch {
    try {
      return run(['pkcs12', '-legacy', '-in', p12Path, ...extraArgs, '-passin', 'env:AGH_P12_PASS'])
    } catch {
      throw new Error(`OpenSSL failed while extracting ${label} from .p12 (verify file and password).`)
    }
  }
}

function extractPemCertificate(rawOutput) {
  const match = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/u.exec(rawOutput)
  if (!match) throw new Error('Could not locate leaf X.509 certificate PEM in .p12.')
  return `${match[0].replaceAll('\r\n', '\n').trim()}\n`
}

export function generateReleaseManifestKey({ outDir, repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const targetDir = assertSafeExternalPath(outDir, { repoRoot, kind: 'directory' })
  const keyPath = join(targetDir, 'manifest.pem')
  const pubPath = join(targetDir, 'manifest.pub')
  if (lstatOrNull(keyPath) || lstatOrNull(pubPath)) {
    throw new Error('Refusing to overwrite existing manifest key files.')
  }
  mkdirSync(targetDir, { recursive: true, mode: 0o700 })
  chmodSync(targetDir, 0o700)

  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  })
  chmodSync(keyPath, 0o600)
  writeFileSync(pubPath, publicKey.export({ type: 'spki', format: 'pem' }).toString(), {
    encoding: 'utf8',
    mode: 0o644,
    flag: 'wx',
  })
  chmodSync(pubPath, 0o644)

  const pubDer = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }))
  return {
    outDir: realpathSync(targetDir),
    manifestPublicKeySha256: createHash('sha256').update(pubDer).digest('hex'),
  }
}

function buildNotaryInput(opts, repoRoot) {
  const hasApiKey = Boolean(opts.notaryKeyFile || opts.notaryKeyId || opts.notaryIssuerId)
  const hasAppleId = Boolean(opts.appleId || opts.applePasswordFile)
  if (hasApiKey === hasAppleId) {
    throw new Error(
      'Specify either App Store Connect API key flags (--notary-key-file, --notary-key-id, --notary-issuer-id) or Apple ID flags (--apple-id, --apple-password-file).',
    )
  }
  if (hasApiKey) {
    if (!opts.notaryKeyFile || !opts.notaryKeyId || !opts.notaryIssuerId) {
      throw new Error(
        'Missing required API key flag(s): --notary-key-file, --notary-key-id, --notary-issuer-id.',
      )
    }
    return {
      mode: 'api-key',
      keyId: opts.notaryKeyId,
      issuerId: opts.notaryIssuerId,
      privateKeyPem: readExistingExternalFile(opts.notaryKeyFile, {
        repoRoot,
        label: 'notary API key',
        encoding: 'utf8',
      }),
    }
  }
  if (!opts.appleId || !opts.applePasswordFile) {
    throw new Error('Missing required Apple ID flag(s): --apple-id and --apple-password-file.')
  }
  return {
    mode: 'apple-id',
    appleId: opts.appleId,
    password: readExistingExternalFile(opts.applePasswordFile, {
      repoRoot,
      label: 'Apple ID password',
      encoding: 'utf8',
    }).replace(/\r?\n$/u, ''),
  }
}

export function packReleaseSigningBundle({
  p12Path,
  p12PasswordFile,
  manifestDir,
  outFile,
  notaryKeyFile = null,
  notaryKeyId = null,
  notaryIssuerId = null,
  appleId = null,
  applePasswordFile = null,
  force = false,
  repoRoot = DEFAULT_REPO_ROOT,
  now = new Date(),
  warnDays = DEFAULT_WARN_DAYS,
} = {}) {
  assertWarnDays(warnDays)
  const safeP12Path = assertSafeExternalPath(p12Path, { repoRoot, kind: 'file' })
  const safeP12PassPath = assertSafeExternalPath(p12PasswordFile, { repoRoot, kind: 'file' })
  const safeManifestDir = assertSafeExternalPath(manifestDir, { repoRoot, kind: 'directory' })
  const safeOutFile = assertSafeExternalPath(outFile, { repoRoot, kind: 'file' })

  const p12Buffer = readExistingExternalFile(safeP12Path, { repoRoot, label: '.p12' })
  const p12Password = readExistingExternalFile(safeP12PassPath, {
    repoRoot,
    label: '.p12 password',
    encoding: 'utf8',
  }).replace(/\r?\n$/u, '')
  const manifestKeyPem = readExistingExternalFile(join(safeManifestDir, 'manifest.pem'), {
    repoRoot,
    label: 'manifest.pem',
    encoding: 'utf8',
  })
  const manifestPubPem = readExistingExternalFile(join(safeManifestDir, 'manifest.pub'), {
    repoRoot,
    label: 'manifest.pub',
    encoding: 'utf8',
  })
  const notary = buildNotaryInput(
    { notaryKeyFile, notaryKeyId, notaryIssuerId, appleId, applePasswordFile },
    repoRoot,
  )

  const openssl = resolveOpenSslBinary()
  const rawCert = extractPkcs12Part(
    openssl,
    safeP12Path,
    p12Password,
    ['-clcerts', '-nokeys'],
    'leaf certificate',
  )
  const rawKey = extractPkcs12Part(openssl, safeP12Path, p12Password, ['-nocerts', '-nodes'], 'private key')
  const certPem = extractPemCertificate(rawCert)

  let leafPrivateKey
  try {
    leafPrivateKey = createPrivateKey({ key: rawKey, format: 'pem' })
  } catch {
    throw new Error('Failed to parse private key extracted from .p12.')
  }
  const cert = new X509Certificate(certPem)
  const keyPubDer = Buffer.from(createPublicKey(leafPrivateKey).export({ type: 'spki', format: 'der' }))
  const certPubDer = Buffer.from(cert.publicKey.export({ type: 'spki', format: 'der' }))
  if (!keyPubDer.equals(certPubDer)) {
    throw new Error('Private key inside .p12 does not match leaf certificate public key.')
  }

  const subject = parseCertificateSubject(cert.subject)
  if (!subject.cn || !subject.ou) {
    throw new Error('Leaf certificate in .p12 must contain both Subject CN and Subject OU.')
  }

  const { bundleBase64, meta } = encodeReleaseBundle(
    {
      schemaVersion: RELEASE_BUNDLE_SCHEMA_VERSION,
      p12Base64: p12Buffer.toString('base64'),
      p12Password,
      certPem,
      identity: subject.cn,
      teamId: subject.ou,
      manifestKeyPem,
      manifestPubPem,
      notary,
    },
    { now, warnDays },
  )
  mkdirSync(dirname(safeOutFile), { recursive: true })
  try {
    writeFileSync(safeOutFile, `${bundleBase64}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: force ? 'w' : 'wx',
    })
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'EEXIST') {
      throw new Error('Refusing to overwrite existing bundle file at target path.')
    }
    throw error
  }
  chmodSync(safeOutFile, 0o600)
  return { outFile: realpathSync(safeOutFile), ...meta }
}

export function validateReleaseEnv({
  env = process.env,
  envName = DEFAULT_RELEASE_ENV_NAME,
  now = new Date(),
  warnDays = DEFAULT_WARN_DAYS,
} = {}) {
  assertWarnDays(warnDays)
  const raw = env[envName]
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`Missing required environment variable ${envName}.`)
  }
  return validateReleaseBundle(raw, { now, warnDays }).meta
}

function writeProtectedFile(filePath, content, mode, encoding) {
  const existing = lstatOrNull(filePath)
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`Refusing to overwrite non-regular path "${filePath}".`)
  }
  writeFileSync(filePath, content, encoding ? { encoding, mode } : { mode })
  chmodSync(filePath, mode)
}

export function restoreReleaseSigningBundle({
  outDir,
  env = process.env,
  envName = DEFAULT_RELEASE_ENV_NAME,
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
  const { payload, meta } = validateReleaseBundle(raw, { now, warnDays })
  mkdirSync(targetDir, { recursive: true, mode: 0o700 })
  chmodSync(targetDir, 0o700)

  writeProtectedFile(join(targetDir, 'code.p12'), Buffer.from(payload.p12Base64, 'base64'), 0o600)
  writeProtectedFile(join(targetDir, 'p12.pass'), `${payload.p12Password}\n`, 0o600, 'utf8')
  writeProtectedFile(join(targetDir, 'cert.pem'), payload.certPem, 0o644, 'utf8')
  writeProtectedFile(join(targetDir, 'manifest.pem'), payload.manifestKeyPem, 0o600, 'utf8')
  writeProtectedFile(join(targetDir, 'manifest.pub'), payload.manifestPubPem, 0o644, 'utf8')

  const metadata = {
    identity: meta.identity,
    teamId: meta.teamId,
    fingerprint: meta.fingerprint,
    notaryMode: meta.notaryMode,
    ...(payload.notary.mode === 'api-key'
      ? { notaryKeyId: payload.notary.keyId, notaryIssuerId: payload.notary.issuerId }
      : { appleId: payload.notary.appleId }),
  }
  if (payload.notary.mode === 'api-key') {
    writeProtectedFile(join(targetDir, 'notary-key.p8'), payload.notary.privateKeyPem, 0o600, 'utf8')
  } else {
    writeProtectedFile(join(targetDir, 'notary-password.txt'), `${payload.notary.password}\n`, 0o600, 'utf8')
  }
  writeProtectedFile(
    join(targetDir, 'metadata.json'),
    `${JSON.stringify(metadata, null, 2)}\n`,
    0o600,
    'utf8',
  )
  return { outDir: realpathSync(targetDir), ...meta }
}

function defaultCommandRunner(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function runChecked(runCommand, command, args, label) {
  const result = runCommand(command, args)
  if (result?.status !== 0) {
    const detail = (result?.stderr || result?.stdout || '').trim()
    throw new Error(`${label} failed${detail ? `: ${detail}` : '.'}`)
  }
  return result
}

function verifyCodesignTarget(
  runCommand,
  targetPath,
  { requirement, expectedTeamId, requireRuntime, verifyArgs, spctlArgs, label },
) {
  runChecked(
    runCommand,
    '/usr/bin/codesign',
    [...verifyArgs, '-R', requirement, targetPath],
    `${label} codesign verification`,
  )
  const display = runChecked(
    runCommand,
    '/usr/bin/codesign',
    ['--display', '--verbose=4', targetPath],
    `${label} codesign display`,
  )
  const output = `${display.stdout}\n${display.stderr}`
  if (!new RegExp(`^TeamIdentifier=${expectedTeamId}$`, 'mu').test(output)) {
    throw new Error(`${label} codesign display missing expected TeamIdentifier=${expectedTeamId}.`)
  }
  if (!/^Authority=Developer ID Application: .+$/mu.test(output)) {
    throw new Error(`${label} codesign display missing Developer ID Application authority.`)
  }
  if (!/^Timestamp=.+$/mu.test(output)) {
    throw new Error(`${label} codesign display missing secure timestamp.`)
  }
  if (requireRuntime && !/^CodeDirectory .*flags=.*\bruntime\b/mu.test(output)) {
    throw new Error(`${label} codesign display missing hardened runtime flag.`)
  }
  runChecked(runCommand, '/usr/bin/xcrun', ['stapler', 'validate', targetPath], `${label} stapler validate`)
  runChecked(runCommand, '/usr/sbin/spctl', [...spctlArgs, targetPath], `${label} spctl assessment`)
}

export function verifyReleaseBundle({
  appPath,
  dmgPath = null,
  expectedTeamId,
  expectedFingerprint,
  skipCodesign = false,
  bundleId = DESKTOP_BUNDLE_ID,
  platform,
  runCommand = defaultCommandRunner,
} = {}) {
  const host = platform ?? process.platform // guards-allow-platform: macOS codesign/stapler/spctl verification.
  if (typeof appPath !== 'string' || appPath.trim().length === 0) {
    throw new Error('Missing required --app path.')
  }
  if (typeof expectedTeamId !== 'string' || !TEAM_ID_RE.test(expectedTeamId)) {
    throw new Error('Expected --expected-team-id to be a 10-character uppercase alphanumeric Team ID.')
  }
  if (typeof expectedFingerprint !== 'string' || !FINGERPRINT_RE.test(expectedFingerprint)) {
    throw new Error('Expected --expected-fingerprint to be a 40-character uppercase hex SHA-1 fingerprint.')
  }

  const resolvedAppPath = resolve(appPath)
  const runtimePath = join(resolvedAppPath, 'Contents', 'Resources', 'runtime', 'desktop-runtime.json')
  if (!existsSync(runtimePath)) throw new Error(`desktop-runtime.json not found at ${runtimePath}.`)
  let runtime
  try {
    runtime = JSON.parse(readFileSync(runtimePath, 'utf8'))
  } catch {
    throw new Error(`Failed to parse ${runtimePath}.`)
  }
  if (runtime?.macCua?.channel !== 'release') {
    throw new Error(`Expected macCua.channel to be "release", got "${String(runtime?.macCua?.channel)}".`)
  }
  if (runtime?.macCua?.keyId !== 'release-1') {
    throw new Error(`Expected macCua.keyId to be "release-1", got "${String(runtime?.macCua?.keyId)}".`)
  }
  if (runtime?.macCua?.teamId !== expectedTeamId) {
    throw new Error(
      `macCua.teamId "${String(runtime?.macCua?.teamId)}" does not match expected teamId "${expectedTeamId}".`,
    )
  }

  const resolvedDmgPath = dmgPath ? resolve(dmgPath) : null
  if (resolvedDmgPath && !existsSync(resolvedDmgPath)) {
    throw new Error(`DMG installer not found at ${resolvedDmgPath}.`)
  }

  if (!skipCodesign) {
    if (host !== 'darwin') {
      throw new Error(
        'codesign/notarization verification requires macOS; pass --skip-codesign to check runtime metadata only.',
      )
    }
    const baseReq = [
      'certificate 1[field.1.2.840.113635.100.6.2.6] exists',
      'certificate leaf[field.1.2.840.113635.100.6.1.13] exists',
      `certificate leaf[subject.OU] = "${expectedTeamId}"`,
      `certificate leaf = H"${expectedFingerprint}"`,
    ]
    verifyCodesignTarget(runCommand, resolvedAppPath, {
      requirement: [`=anchor apple generic and identifier "${bundleId}"`, ...baseReq].join(' and '),
      expectedTeamId,
      requireRuntime: true,
      verifyArgs: ['--verify', '--strict', '--deep'],
      spctlArgs: ['--assess', '--type', 'execute', '-v'],
      label: 'App',
    })
    if (resolvedDmgPath) {
      verifyCodesignTarget(runCommand, resolvedDmgPath, {
        requirement: ['=anchor apple generic', ...baseReq].join(' and '),
        expectedTeamId,
        requireRuntime: false,
        verifyArgs: ['--verify', '--verbose=2'],
        spctlArgs: ['--assess', '--type', 'open', '--context', 'context:primary-signature', '-v'],
        label: 'DMG',
      })
    }
  }

  return {
    ok: true,
    channel: 'release',
    teamId: expectedTeamId,
    fingerprint: expectedFingerprint,
    appPath: resolvedAppPath,
    ...(resolvedDmgPath ? { dmgPath: resolvedDmgPath } : {}),
  }
}

function parseNonNegativeInt(flag, value) {
  if (!/^\d+$/u.test(value)) throw new Error(`Invalid value for ${flag}: expected a non-negative integer.`)
  return Number(value)
}

export function parseCliArgs(argv) {
  const options = {
    command: null,
    outDir: null,
    outFile: null,
    p12Path: null,
    p12PasswordFile: null,
    manifestDir: null,
    notaryKeyFile: null,
    notaryKeyId: null,
    notaryIssuerId: null,
    appleId: null,
    applePasswordFile: null,
    force: false,
    warnDays: DEFAULT_WARN_DAYS,
    envName: DEFAULT_RELEASE_ENV_NAME,
    appPath: null,
    dmgPath: null,
    expectedTeamId: null,
    expectedFingerprint: null,
    skipCodesign: false,
    json: false,
  }
  const setCommand = (name) => {
    if (options.command) throw new Error(`Multiple commands specified: --${options.command} and --${name}.`)
    options.command = name
  }
  const valueFlags = {
    '--out-dir': 'outDir',
    '--out-file': 'outFile',
    '--p12': 'p12Path',
    '--p12-password-file': 'p12PasswordFile',
    '--manifest-dir': 'manifestDir',
    '--notary-key-file': 'notaryKeyFile',
    '--notary-key-id': 'notaryKeyId',
    '--notary-issuer-id': 'notaryIssuerId',
    '--apple-id': 'appleId',
    '--apple-password-file': 'applePasswordFile',
    '--env-name': 'envName',
    '--app': 'appPath',
    '--dmg': 'dmgPath',
    '--expected-team-id': 'expectedTeamId',
    '--expected-fingerprint': 'expectedFingerprint',
  }
  const commands = ['generate-manifest-key', 'pack', 'validate-env', 'restore', 'verify-bundle']
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const cmd = arg.startsWith('--') ? arg.slice(2) : null
    if (cmd && commands.includes(cmd)) setCommand(cmd)
    else if (Object.hasOwn(valueFlags, arg)) {
      i += 1
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`)
      options[valueFlags[arg]] = argv[i]
    } else if (arg === '--warn-days') {
      i += 1
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`)
      options.warnDays = parseNonNegativeInt(arg, argv[i])
    } else if (arg === '--force') options.force = true
    else if (arg === '--skip-codesign') options.skipCodesign = true
    else if (arg === '--json') options.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!options.command) {
    throw new Error(
      'Specify one command: --generate-manifest-key, --pack, --validate-env, --restore, or --verify-bundle.',
    )
  }
  return options
}

function formatSummary(command, result) {
  if (command === 'generate-manifest-key') {
    return `outDir=${result.outDir} manifestPublicKeySha256=${result.manifestPublicKeySha256}\n`
  }
  if (command === 'verify-bundle') {
    const dmgSuffix = result.dmgPath ? ` dmg=${result.dmgPath}` : ''
    return `Verified ${result.appPath}${dmgSuffix} (channel=${result.channel}, teamId=${result.teamId}, fingerprint=${result.fingerprint})\n`
  }
  const location = result.outFile
    ? ` outFile=${result.outFile}`
    : result.outDir
      ? ` outDir=${result.outDir}`
      : ''
  return `teamId=${result.teamId} fingerprint=${result.fingerprint} notaryMode=${result.notaryMode} validTo=${result.validTo} daysRemaining=${result.daysRemaining}${location}\n`
}

const isDirectEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectEntry) {
  try {
    const options = parseCliArgs(process.argv.slice(2))
    let result
    if (options.command === 'generate-manifest-key') result = generateReleaseManifestKey(options)
    else if (options.command === 'pack') result = packReleaseSigningBundle(options)
    else if (options.command === 'validate-env') result = validateReleaseEnv(options)
    else if (options.command === 'restore') result = restoreReleaseSigningBundle(options)
    else if (options.command === 'verify-bundle') result = verifyReleaseBundle(options)
    if (result?.expiringSoon) {
      process.stderr.write(
        `Warning: macOS release signing certificate ${result.fingerprint} expires in ${result.daysRemaining} day(s) (${result.validTo}).\n`,
      )
    }
    process.stdout.write(
      options.json ? `${JSON.stringify(result)}\n` : formatSummary(options.command, result),
    )
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
