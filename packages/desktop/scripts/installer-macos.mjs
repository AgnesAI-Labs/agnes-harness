import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const desktopRoot = fileURLToPath(new URL('../', import.meta.url))
const DEVELOPER_ID_RE = /^Developer ID Application: [^\r\n]+ \([A-Z0-9]{10}\)$/u
const TEAM_ID_RE = /^[A-Z0-9]{10}$/u
const NOTARY_TIMEOUT_MS = 30 * 60_000
const HDIUTIL_CREATE_MAX_ATTEMPTS = 4
const HDIUTIL_RETRY_BASE_DELAY_MS = 2_000
const HDIUTIL_RESOURCE_BUSY_RE = /resource busy/i

function defaultSleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms)
  })
}

function isHdiutilResourceBusyError(error) {
  return [error?.stderr, error?.stdout, error?.message].some(
    (value) => value != null && HDIUTIL_RESOURCE_BUSY_RE.test(String(value)),
  )
}

function validateRetryOptions({ maxHdiutilAttempts, hdiutilRetryBaseDelayMs }) {
  if (!Number.isInteger(maxHdiutilAttempts) || maxHdiutilAttempts < 1) {
    throw new Error(
      `Invalid maxHdiutilAttempts "${String(maxHdiutilAttempts)}". Expected a positive integer >= 1.`,
    )
  }
  if (!Number.isInteger(hdiutilRetryBaseDelayMs) || hdiutilRetryBaseDelayMs < 0) {
    throw new Error(
      `Invalid hdiutilRetryBaseDelayMs "${String(hdiutilRetryBaseDelayMs)}". Expected a non-negative integer >= 0.`,
    )
  }
  return {
    maxAttempts: maxHdiutilAttempts,
    baseDelayMs: hdiutilRetryBaseDelayMs,
  }
}

async function createDmgWithRetry({
  volname,
  stagingRoot,
  outputPath,
  execFileImpl,
  sleepImpl,
  maxAttempts,
  baseDelayMs,
}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await execFileImpl(
        'hdiutil',
        ['create', '-volname', volname, '-srcfolder', stagingRoot, '-ov', '-format', 'UDZO', outputPath],
        { maxBuffer: 8 * 1024 * 1024 },
      )
      return
    } catch (error) {
      await rm(outputPath, { force: true }).catch(() => undefined)
      if (!isHdiutilResourceBusyError(error) || attempt >= maxAttempts) {
        throw error
      }
      const delayMs = baseDelayMs * 2 ** (attempt - 1)
      process.stderr.write(
        `hdiutil create failed with Resource busy (attempt ${attempt}/${maxAttempts}); retrying in ${delayMs}ms...\n`,
      )
      await sleepImpl(delayMs)
    }
  }
}

export function parseArgs(argv) {
  const defaultArch = process.arch // guards-allow-platform: default macOS DMG arch.
  const options = {
    arch: defaultArch,
    appPath: null,
    out: null,
    volname: 'Agnes Harness',
    signIdentity: null,
    notaryProfile: null,
    teamId: null,
    json: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (index >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[index]
    }
    if (arg === '--arch') options.arch = next()
    else if (arg === '--app-path') options.appPath = next()
    else if (arg === '--out') options.out = next()
    else if (arg === '--volname') options.volname = next()
    else if (arg === '--sign-identity') options.signIdentity = next()
    else if (arg === '--notary-profile') options.notaryProfile = next()
    else if (arg === '--team-id') options.teamId = next()
    else if (arg === '--json') options.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

function validateSigningOptions({ signIdentity, notaryProfile, teamId }) {
  const hasAny = Boolean(signIdentity || notaryProfile || teamId)
  if (!hasAny) return null
  if (!signIdentity || !notaryProfile || !teamId) {
    throw new Error(
      'Signing a macOS DMG requires all three options: --sign-identity, --notary-profile, and --team-id.',
    )
  }
  if (typeof teamId !== 'string' || !TEAM_ID_RE.test(teamId)) {
    throw new Error(
      `Invalid Apple Team ID "${String(teamId)}". Expected 10 uppercase alphanumeric characters.`,
    )
  }
  if (
    typeof signIdentity !== 'string' ||
    !DEVELOPER_ID_RE.test(signIdentity) ||
    !signIdentity.endsWith(`(${teamId})`)
  ) {
    throw new Error(
      `Invalid Developer ID Application identity "${String(signIdentity)}" for team "${teamId}".`,
    )
  }
  if (
    typeof notaryProfile !== 'string' ||
    notaryProfile.trim().length === 0 ||
    notaryProfile.startsWith('-')
  ) {
    throw new Error(`Invalid notary keychain profile "${String(notaryProfile)}".`)
  }
  return { signIdentity, notaryProfile, teamId }
}

async function hashFileSha256(filePath) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

async function signAndNotarizeDmg(outputPath, signing, execFileImpl) {
  const opts = { maxBuffer: 8 * 1024 * 1024 }
  await execFileImpl(
    '/usr/bin/codesign',
    ['--force', '--sign', signing.signIdentity, '--timestamp', outputPath],
    opts,
  )
  await execFileImpl('/usr/bin/codesign', ['--verify', '--verbose=2', outputPath], opts)
  const notaryResult = await execFileImpl(
    '/usr/bin/xcrun',
    [
      'notarytool',
      'submit',
      outputPath,
      '--keychain-profile',
      signing.notaryProfile,
      '--wait',
      '--output-format',
      'json',
    ],
    { ...opts, timeout: NOTARY_TIMEOUT_MS },
  )
  let parsed
  try {
    parsed = JSON.parse(String(notaryResult?.stdout ?? ''))
  } catch {
    throw new Error('Failed to parse notarytool JSON response while notarizing DMG.')
  }
  if (parsed?.status !== 'Accepted') {
    throw new Error(
      `DMG notarization was not accepted (status=${String(parsed?.status)}, id=${String(parsed?.id ?? 'unknown')}).`,
    )
  }
  await execFileImpl('/usr/bin/xcrun', ['stapler', 'staple', outputPath], opts)
  await execFileImpl('/usr/bin/xcrun', ['stapler', 'validate', outputPath], opts)
  await execFileImpl(
    '/usr/sbin/spctl',
    ['--assess', '--type', 'open', '--context', 'context:primary-signature', '-v', outputPath],
    opts,
  )
}

export async function createMacDmg({
  arch,
  appPath = null,
  out = null,
  volname = 'Agnes Harness',
  signIdentity = null,
  notaryProfile = null,
  teamId = null,
  execFileImpl = execFileAsync,
  sleepImpl = defaultSleep,
  maxHdiutilAttempts = HDIUTIL_CREATE_MAX_ATTEMPTS,
  hdiutilRetryBaseDelayMs = HDIUTIL_RETRY_BASE_DELAY_MS,
  platform,
} = {}) {
  const hostPlatform = platform ?? process.platform // guards-allow-platform: macOS DMG build tools check.
  const targetArch = arch ?? process.arch // guards-allow-platform: default macOS DMG arch.
  if (hostPlatform !== 'darwin') {
    throw new Error('installer-macos.mjs can only run on macOS.')
  }
  if (targetArch !== 'arm64' && targetArch !== 'x64') {
    throw new Error(`Unsupported macOS arch "${targetArch}". Expected "arm64" or "x64".`)
  }
  const signing = validateSigningOptions({ signIdentity, notaryProfile, teamId })
  const retry = validateRetryOptions({ maxHdiutilAttempts, hdiutilRetryBaseDelayMs })
  const resolvedAppPath = resolve(
    appPath ??
      join(desktopRoot, 'dist', 'bundles', `Agnes Harness-darwin-${targetArch}`, 'Agnes Harness.app'),
  )
  if (!existsSync(resolvedAppPath) || !resolvedAppPath.endsWith('.app')) {
    throw new Error(`macOS app bundle not found at ${resolvedAppPath}`)
  }
  const filename = `Agnes-Harness-macos-${targetArch}.dmg`
  const outputPath = resolve(out ?? join(desktopRoot, 'dist', 'installers', filename))
  await mkdir(dirname(outputPath), { recursive: true })

  const stagingRoot = await mkdtemp(join(tmpdir(), 'agh-dmg-stage-'))
  try {
    const stagedApp = join(stagingRoot, basename(resolvedAppPath))
    await execFileImpl('ditto', [resolvedAppPath, stagedApp], { maxBuffer: 8 * 1024 * 1024 })
    await symlink('/Applications', join(stagingRoot, 'Applications'))
    await createDmgWithRetry({
      volname,
      stagingRoot,
      outputPath,
      execFileImpl,
      sleepImpl,
      maxAttempts: retry.maxAttempts,
      baseDelayMs: retry.baseDelayMs,
    })
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
  }

  if (signing) {
    try {
      await signAndNotarizeDmg(outputPath, signing, execFileImpl)
    } catch (error) {
      await rm(outputPath, { force: true }).catch(() => undefined)
      throw error
    }
  }

  const info = await stat(outputPath)
  const sha256 = await hashFileSha256(outputPath)
  return {
    platformKey: `darwin-${targetArch}`,
    filename: basename(outputPath),
    path: outputPath,
    sha256,
    size: info.size,
    format: 'dmg',
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectEntry) {
  const options = parseArgs(process.argv.slice(2))
  const result = await createMacDmg(options)
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } else {
    process.stdout.write(`Created ${result.path} (${result.size} bytes, sha256=${result.sha256})\n`)
  }
}
