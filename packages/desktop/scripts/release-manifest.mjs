import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_KEY_ID,
  DESKTOP_UPDATE_PUBLIC_KEYS,
  isLoopbackFeedUrl,
  resolvePublicKey,
} from '../src/updater/keys.mjs'
import { verifyAndParseManifest } from '../src/updater/manifest.mjs'
import { isStrictSemver } from '../src/updater/semver.mjs'

const desktopRoot = fileURLToPath(new URL('../', import.meta.url))
const PRODUCTION_REPO_BASE = 'https://github.com/AgnesAI-Labs/agnes-harness'
const HEX_40 = /^[a-f0-9]{40}$/u
const HEX_64 = /^[a-f0-9]{64}$/u

export const CANONICAL_PLATFORM_ASSETS = Object.freeze([
  { platformKey: 'darwin-arm64', filename: 'Agnes-Harness-macos-arm64.dmg', format: 'dmg' },
  { platformKey: 'darwin-x64', filename: 'Agnes-Harness-macos-x64.dmg', format: 'dmg' },
  { platformKey: 'win32-x64', filename: 'Agnes-Harness-windows-x64-setup.exe', format: 'inno-setup' },
])

export function generateSigningKeypair(keyId = DEFAULT_KEY_ID) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const rawPublicBase64 = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }))
    .subarray(-32)
    .toString('base64')
  return { keyId, publicKey, privateKey, publicPem, privatePem, rawPublicBase64 }
}

async function hashFileSha256(filePath) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

function parsePrivateKey(rawPem) {
  if (typeof rawPem !== 'string' || rawPem.trim().length === 0) {
    throw new Error('Ed25519 private signing key is empty.')
  }
  const normalized = rawPem.includes('\\n') ? rawPem.replaceAll('\\n', '\n') : rawPem
  const key = createPrivateKey({ key: normalized.trim(), format: 'pem' })
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Signing key must be an Ed25519 PKCS#8 private key.')
  }
  return key
}

async function resolveNotes({ releaseNotesPath, version, noteEn, noteZh }) {
  if (releaseNotesPath && existsSync(releaseNotesPath)) {
    const parsed = JSON.parse(await readFile(releaseNotesPath, 'utf8'))
    const entry = parsed?.[version]
    if (entry && Array.isArray(entry.en) && Array.isArray(entry['zh-CN'])) {
      return { en: [...entry.en], 'zh-CN': [...entry['zh-CN']] }
    }
  }
  return {
    en: noteEn.length > 0 ? [...noteEn] : [`Agnes Harness v${version}`],
    'zh-CN': noteZh.length > 0 ? [...noteZh] : [`Agnes Harness v${version}`],
  }
}

async function collectAssets({ assetsDir, metadataEntries }) {
  const byPlatform = new Map()
  if (assetsDir) {
    for (const spec of CANONICAL_PLATFORM_ASSETS) {
      const candidate = join(assetsDir, spec.filename)
      if (!existsSync(candidate)) continue
      const info = await stat(candidate)
      const sha256 = await hashFileSha256(candidate)
      byPlatform.set(spec.platformKey, {
        platformKey: spec.platformKey,
        filename: spec.filename,
        sha256,
        size: info.size,
        format: spec.format,
      })
    }
  }
  for (const entry of metadataEntries) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Asset metadata entry must be an object.')
    }
    const { platformKey, filename, sha256, size, format } = entry
    const spec = CANONICAL_PLATFORM_ASSETS.find((item) => item.platformKey === platformKey)
    if (!spec) throw new Error(`Unsupported platformKey "${String(platformKey)}".`)
    if (typeof filename !== 'string' || filename.length === 0) {
      throw new Error(`Invalid filename for ${platformKey}.`)
    }
    if (typeof sha256 !== 'string' || !HEX_64.test(sha256)) {
      throw new Error(`Invalid sha256 for ${platformKey}.`)
    }
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 1) {
      throw new Error(`Invalid size for ${platformKey}.`)
    }
    if (format !== spec.format) {
      throw new Error(`Invalid format "${String(format)}" for ${platformKey}.`)
    }
    byPlatform.set(platformKey, { platformKey, filename, sha256, size, format })
  }
  if (byPlatform.size === 0) {
    throw new Error('No desktop installer assets were provided via --assets-dir or --metadata-json.')
  }
  return CANONICAL_PLATFORM_ASSETS.map((spec) => byPlatform.get(spec.platformKey)).filter(Boolean)
}

export async function buildSignedManifestAndChecksums({
  version,
  commit,
  tag = `desktop-v${version}`,
  minSupportedVersion = '0.1.1',
  publishedAt = new Date().toISOString(),
  assetsDir = null,
  metadataEntries = [],
  outDir,
  releaseNotesPath = join(desktopRoot, 'release-notes.json'),
  noteEn = [],
  noteZh = [],
  keyId = DEFAULT_KEY_ID,
  privateKeyPem,
  baseDownloadUrl = null,
  requireBuiltinKey = false,
  builtinPublicKeys = DESKTOP_UPDATE_PUBLIC_KEYS,
}) {
  if (!isStrictSemver(version)) {
    throw new Error(`Invalid version "${String(version)}". Expected strict 3-part SemVer.`)
  }
  const expectedTag = `desktop-v${version}`
  if (tag !== expectedTag) {
    throw new Error(`Tag "${String(tag)}" must match "${expectedTag}".`)
  }
  if (typeof commit !== 'string' || !HEX_40.test(commit)) {
    throw new Error(`Invalid commit SHA "${String(commit)}". Expected 40-char lowercase hex.`)
  }
  if (!isStrictSemver(minSupportedVersion)) {
    throw new Error(`Invalid minSupportedVersion "${String(minSupportedVersion)}".`)
  }
  if (!outDir) {
    throw new Error('Missing required --out-dir.')
  }

  let mode = 'production'
  let loopbackOrigin = null
  let normalizedBase = null
  if (baseDownloadUrl) {
    const parsedBase = isLoopbackFeedUrl(baseDownloadUrl)
    if (!parsedBase) {
      throw new Error('--base-download-url must be an exact http://127.0.0.1:<port>/... URL.')
    }
    mode = 'loopback'
    loopbackOrigin = parsedBase.origin
    normalizedBase = baseDownloadUrl.replace(/\/+$/u, '')
  }

  const privateKey = parsePrivateKey(privateKeyPem)
  const publicKey = createPublicKey(privateKey)
  const notes = await resolveNotes({ releaseNotesPath, version, noteEn, noteZh })
  const collected = await collectAssets({ assetsDir, metadataEntries })

  const assets = {}
  const checksumLines = []
  for (const item of collected) {
    const url =
      mode === 'loopback'
        ? `${normalizedBase}/${item.filename}`
        : `${PRODUCTION_REPO_BASE}/releases/download/${tag}/${item.filename}`
    assets[item.platformKey] = {
      filename: item.filename,
      url,
      sha256: item.sha256,
      size: item.size,
      format: item.format,
    }
    checksumLines.push(`${item.sha256}  ${item.filename}`)
  }

  const payloadObject = {
    schemaVersion: 1,
    channel: 'latest',
    version,
    tag,
    commit,
    publishedAt,
    minSupportedVersion,
    releaseUrl:
      mode === 'loopback'
        ? `${normalizedBase}/releases/${tag}`
        : `${PRODUCTION_REPO_BASE}/releases/tag/${tag}`,
    notes,
    assets,
  }
  const payloadString = JSON.stringify(payloadObject)
  const signature = sign(null, Buffer.from(payloadString, 'utf8'), privateKey).toString('base64')
  const envelopeText = `${JSON.stringify(
    {
      schemaVersion: 1,
      keyId,
      payload: payloadString,
      signature,
    },
    null,
    2,
  )}\n`

  const selfCheck = verifyAndParseManifest(envelopeText, {
    publicKeys: { [keyId]: publicKey },
    mode,
    loopbackOrigin,
  })
  if (!selfCheck.ok) {
    throw new Error(`Generated desktop-update.json failed self-verification: ${selfCheck.message}`)
  }

  if (requireBuiltinKey) {
    const builtinKey = resolvePublicKey(keyId, builtinPublicKeys)
    if (!builtinKey.ok) {
      throw new Error(
        `Built-in public key check failed (${builtinKey.code}) for keyId "${keyId}": ${builtinKey.message} Configure packages/desktop/src/updater/keys.mjs before publishing a production release.`,
      )
    }
    const derivedDer = publicKey.export({ type: 'spki', format: 'der' })
    const builtinDer = builtinKey.key.export({ type: 'spki', format: 'der' })
    if (!Buffer.from(derivedDer).equals(Buffer.from(builtinDer))) {
      throw new Error(
        `Signing private key does not match built-in public key for keyId "${keyId}" in packages/desktop/src/updater/keys.mjs.`,
      )
    }
  }

  const resolvedOutDir = resolve(outDir)
  await mkdir(resolvedOutDir, { recursive: true })
  const manifestPath = join(resolvedOutDir, 'desktop-update.json')
  const checksumsPath = join(resolvedOutDir, 'SHA256SUMS.txt')
  const checksumsText = `${checksumLines.join('\n')}\n`
  await writeFile(manifestPath, envelopeText, 'utf8')
  await writeFile(checksumsPath, checksumsText, 'utf8')

  return {
    manifestPath,
    checksumsPath,
    envelopeText,
    checksumsText,
    payload: selfCheck.payload,
  }
}

function parseCliArgs(argv) {
  const options = {
    generateKeypair: false,
    version: null,
    commit: null,
    tag: null,
    minSupportedVersion: '0.1.1',
    publishedAt: new Date().toISOString(),
    assetsDir: null,
    metadataFiles: [],
    outDir: null,
    releaseNotesPath: join(desktopRoot, 'release-notes.json'),
    noteEn: [],
    noteZh: [],
    keyId: DEFAULT_KEY_ID,
    privateKeyEnv: 'AGH_DESKTOP_UPDATE_SIGNING_KEY',
    privateKeyFile: null,
    baseDownloadUrl: null,
    requireBuiltinKey: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (index >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[index]
    }
    if (arg === '--generate-keypair') options.generateKeypair = true
    else if (arg === '--version') options.version = next()
    else if (arg === '--commit') options.commit = next()
    else if (arg === '--tag') options.tag = next()
    else if (arg === '--min-supported-version') options.minSupportedVersion = next()
    else if (arg === '--published-at') options.publishedAt = next()
    else if (arg === '--assets-dir') options.assetsDir = resolve(next())
    else if (arg === '--metadata-json') options.metadataFiles.push(resolve(next()))
    else if (arg === '--out-dir') options.outDir = resolve(next())
    else if (arg === '--release-notes') options.releaseNotesPath = resolve(next())
    else if (arg === '--note-en') options.noteEn.push(next())
    else if (arg === '--note-zh') options.noteZh.push(next())
    else if (arg === '--key-id') options.keyId = next()
    else if (arg === '--private-key-env') options.privateKeyEnv = next()
    else if (arg === '--private-key-file') options.privateKeyFile = resolve(next())
    else if (arg === '--base-download-url') options.baseDownloadUrl = next()
    else if (arg === '--require-builtin-key') options.requireBuiltinKey = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

const isDirectEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectEntry) {
  const options = parseCliArgs(process.argv.slice(2))
  if (options.generateKeypair) {
    const generated = generateSigningKeypair(options.keyId)
    process.stdout.write(
      [
        `# Add this public key to packages/desktop/src/updater/keys.mjs under keyId "${generated.keyId}":`,
        generated.publicPem.trim(),
        '',
        `# Raw 32-byte base64 public key (for loopback test override):`,
        generated.rawPublicBase64,
        '',
        '# Store this private key ONLY in GitHub Secret AGH_DESKTOP_UPDATE_SIGNING_KEY and offline backup.',
        '# NEVER commit the private key to the repository:',
        generated.privatePem.trim(),
        '',
      ].join('\n'),
    )
    process.exit(0)
  }

  const metadataEntries = []
  for (const filePath of options.metadataFiles) {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'))
    if (Array.isArray(parsed)) metadataEntries.push(...parsed)
    else metadataEntries.push(parsed)
  }

  const privateKeyPem = options.privateKeyFile
    ? await readFile(options.privateKeyFile, 'utf8')
    : process.env[options.privateKeyEnv]
  if (!privateKeyPem) {
    throw new Error(`Missing signing private key. Set ${options.privateKeyEnv} or pass --private-key-file.`)
  }

  const result = await buildSignedManifestAndChecksums({
    version: options.version,
    commit: options.commit,
    tag: options.tag ?? `desktop-v${options.version}`,
    minSupportedVersion: options.minSupportedVersion,
    publishedAt: options.publishedAt,
    assetsDir: options.assetsDir,
    metadataEntries,
    outDir: options.outDir,
    releaseNotesPath: options.releaseNotesPath,
    noteEn: options.noteEn,
    noteZh: options.noteZh,
    keyId: options.keyId,
    privateKeyPem,
    baseDownloadUrl: options.baseDownloadUrl,
    requireBuiltinKey: options.requireBuiltinKey,
  })
  process.stdout.write(`Generated and verified ${result.manifestPath} and ${result.checksumsPath}\n`)
}
