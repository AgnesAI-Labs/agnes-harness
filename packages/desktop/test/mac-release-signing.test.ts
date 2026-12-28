import { execFileSync } from 'node:child_process'
import { createPublicKey, generateKeyPairSync, verify as verifyCrypto, X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_APP_ENTITLEMENTS,
  DEFAULT_NODE_ENTITLEMENTS,
  isMachOBuffer,
  planDesktopSigning,
  signDesktopBundle,
} from '../scripts/mac-desktop-signer.mjs'
import {
  DEFAULT_RELEASE_ENV_NAME,
  DESKTOP_BUNDLE_ID,
  encodeReleaseBundle,
  generateReleaseManifestKey,
  packReleaseSigningBundle,
  parseCertificateSubject,
  RELEASE_BUNDLE_SCHEMA_VERSION,
  restoreReleaseSigningBundle,
  validateReleaseBundle,
  verifyReleaseBundle,
} from '../scripts/mac-release-signing.mjs'

const signingScriptPath = fileURLToPath(new URL('../scripts/mac-release-signing.mjs', import.meta.url))
const manifestSignerPath = fileURLToPath(
  new URL('../scripts/mac-release-manifest-signer.mjs', import.meta.url),
)
const repoRoot = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const TEAM_ID = 'ABCDE12345'
const IDENTITY = `Developer ID Application: Test Org, Inc. (${TEAM_ID})`
const ISSUER_UUID = '11111111-2222-3333-4444-555555555555'
const tempDirs: string[] = []

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'agh-mac-release-signing-test-'))
  tempDirs.push(dir)
  return dir
}

function resolveOpenSsl() {
  if (process.platform === 'darwin') {
    for (const candidate of [
      '/opt/homebrew/opt/openssl@3/bin/openssl',
      '/usr/local/opt/openssl@3/bin/openssl',
    ]) {
      if (existsSync(candidate)) return candidate
    }
  }
  return 'openssl'
}

function runCli(
  scriptPath: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; input?: Buffer } = {},
) {
  return execFileSync(process.execPath, [scriptPath, ...args], {
    encoding: options.input ? undefined : 'utf8',
    env: options.env ?? process.env,
    input: options.input,
    stdio: [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  })
}

async function createSyntheticDevIdP12(
  workDir: string,
  {
    cn = IDENTITY,
    ou = TEAM_ID,
    days = 365,
    isCa = false,
    includeCodeSigningEku = true,
    p12Pass = 'test-pass',
  } = {},
) {
  const openssl = resolveOpenSsl()
  const keyPath = join(workDir, 'dev.key')
  const certPath = join(workDir, 'dev.crt')
  const p12Path = join(workDir, 'dev.p12')
  const passFile = join(workDir, 'p12.pass')
  await writeFile(passFile, `${p12Pass}\n`, { mode: 0o600 })

  const args = [
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-x509',
    '-days',
    String(days),
    '-subj',
    `/CN=${cn}/OU=${ou}/O=Test Org`,
    '-addext',
    `basicConstraints=critical,CA:${isCa ? 'true' : 'false'}`,
    '-addext',
    isCa ? 'keyUsage=critical,digitalSignature,keyCertSign' : 'keyUsage=critical,digitalSignature',
  ]
  if (includeCodeSigningEku) {
    args.push('-addext', 'extendedKeyUsage=critical,codeSigning')
  }
  args.push('-keyout', keyPath, '-out', certPath)
  execFileSync(openssl, args, { stdio: 'pipe' })

  execFileSync(
    openssl,
    [
      'pkcs12',
      '-export',
      '-inkey',
      keyPath,
      '-in',
      certPath,
      '-out',
      p12Path,
      '-passout',
      `file:${passFile}`,
    ],
    { stdio: 'pipe' },
  )

  const certPem = await readFile(certPath, 'utf8')
  const p12Base64 = (await readFile(p12Path)).toString('base64')
  const cert = new X509Certificate(certPem)
  const fingerprint = cert.fingerprint.replaceAll(':', '').toUpperCase()
  return { certPem, p12Path, passFile, p12Base64, p12Pass, fingerprint }
}

function makeEd25519Pair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    manifestKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    manifestPubPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}

function makeEcPrivatePem() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('macOS release signing bundle validation and CLI lifecycle', () => {
  it('validates api-key and apple-id bundles and rejects malformed/mismatched/expired payloads', async () => {
    const work = await makeTempDir()
    const devId = await createSyntheticDevIdP12(work, { days: 200 })
    const ed = makeEd25519Pair()
    const ecPem = makeEcPrivatePem()

    const apiKeyPayload = {
      schemaVersion: RELEASE_BUNDLE_SCHEMA_VERSION,
      p12Base64: devId.p12Base64,
      p12Password: devId.p12Pass,
      certPem: devId.certPem,
      identity: IDENTITY,
      teamId: TEAM_ID,
      manifestKeyPem: ed.manifestKeyPem,
      manifestPubPem: ed.manifestPubPem,
      notary: {
        mode: 'api-key',
        keyId: 'AB12CD34EF',
        issuerId: ISSUER_UUID,
        privateKeyPem: ecPem,
      },
    }
    const encodedApi = encodeReleaseBundle(apiKeyPayload)
    expect(encodedApi.meta).toMatchObject({
      identity: IDENTITY,
      teamId: TEAM_ID,
      fingerprint: devId.fingerprint,
      notaryMode: 'api-key',
      expiringSoon: false,
    })
    expect(validateReleaseBundle(encodedApi.bundleBase64).meta.fingerprint).toBe(devId.fingerprint)
    expect(parseCertificateSubject(new X509Certificate(devId.certPem).subject)).toMatchObject({
      cn: IDENTITY,
      ou: TEAM_ID,
    })

    const appleIdPayload = {
      ...apiKeyPayload,
      notary: {
        mode: 'apple-id',
        appleId: 'release@example.com',
        password: 'app-pass',
      },
    }
    const encodedAppleId = encodeReleaseBundle(appleIdPayload)
    expect(encodedAppleId.meta.notaryMode).toBe('apple-id')
    expect(validateReleaseBundle(encodedAppleId.bundleBase64).meta.notaryMode).toBe('apple-id')

    // Expiring soon warning (<90 days) and expired / not-yet-valid rejections
    const soonDir = join(work, 'soon')
    await mkdir(soonDir, { recursive: true })
    const soonCert = await createSyntheticDevIdP12(soonDir, { days: 30 })
    const soonBundle = encodeReleaseBundle({
      ...apiKeyPayload,
      p12Base64: soonCert.p12Base64,
      certPem: soonCert.certPem,
    })
    expect(soonBundle.meta.expiringSoon).toBe(true)
    expect(soonBundle.meta.daysRemaining).toBeLessThan(90)
    expect(() =>
      validateReleaseBundle(soonBundle.bundleBase64, {
        now: new Date(Date.parse(soonBundle.meta.validTo) + 60_000),
      }),
    ).toThrow(/expired/i)
    expect(() =>
      validateReleaseBundle(soonBundle.bundleBase64, {
        now: new Date(Date.parse(soonBundle.meta.validFrom) - 60_000),
      }),
    ).toThrow(/not yet valid/i)

    // Non-Developer-ID CN rejected
    const badCnDir = join(work, 'bad-cn')
    await mkdir(badCnDir, { recursive: true })
    const badCn = await createSyntheticDevIdP12(badCnDir, { cn: 'Agnes Harness Local Desktop' })
    expect(() =>
      encodeReleaseBundle({
        ...apiKeyPayload,
        certPem: badCn.certPem,
        identity: 'Agnes Harness Local Desktop',
      }),
    ).toThrow(/Developer ID Application/)

    // Team ID / OU mismatch rejected
    const badOuDir = join(work, 'bad-ou')
    await mkdir(badOuDir, { recursive: true })
    const badOu = await createSyntheticDevIdP12(badOuDir, { ou: 'ZZZZZ99999' })
    expect(() => encodeReleaseBundle({ ...apiKeyPayload, certPem: badOu.certPem })).toThrow(/teamId/)

    // Missing codeSigning EKU rejected
    const noEkuDir = join(work, 'no-eku')
    await mkdir(noEkuDir, { recursive: true })
    const noEku = await createSyntheticDevIdP12(noEkuDir, { includeCodeSigningEku: false })
    expect(() => encodeReleaseBundle({ ...apiKeyPayload, certPem: noEku.certPem })).toThrow(/codeSigning/)

    // CA cert rejected
    const caDir = join(work, 'ca')
    await mkdir(caDir, { recursive: true })
    const caCert = await createSyntheticDevIdP12(caDir, { isCa: true })
    expect(() => encodeReleaseBundle({ ...apiKeyPayload, certPem: caCert.certPem })).toThrow(/CA certificate/)

    // Mismatched Ed25519 pair and CRLF manifestPubPem rejected
    const otherEd = makeEd25519Pair()
    expect(() => encodeReleaseBundle({ ...apiKeyPayload, manifestPubPem: otherEd.manifestPubPem })).toThrow(
      /does not match manifestPubPem/,
    )
    expect(() =>
      encodeReleaseBundle({ ...apiKeyPayload, manifestPubPem: ed.manifestPubPem.replaceAll('\n', '\r\n') }),
    ).toThrow(/canonical LF/)

    // Unknown top-level key, unknown notary key, unknown notary mode rejected
    expect(() => encodeReleaseBundle({ ...apiKeyPayload, extraKey: 'nope' })).toThrow(/unexpected: extraKey/)
    expect(() =>
      encodeReleaseBundle({ ...apiKeyPayload, notary: { ...apiKeyPayload.notary, extra: true } }),
    ).toThrow(/unexpected: extra/)
    expect(() => encodeReleaseBundle({ ...apiKeyPayload, notary: { mode: 'unknown' } })).toThrow(
      /Unsupported notary mode/,
    )

    // Invalid API key UUID or non-EC key rejected
    expect(() =>
      encodeReleaseBundle({
        ...apiKeyPayload,
        notary: { ...apiKeyPayload.notary, issuerId: 'not-a-uuid' },
      }),
    ).toThrow(/valid UUID/)
    expect(() =>
      encodeReleaseBundle({
        ...apiKeyPayload,
        notary: { ...apiKeyPayload.notary, privateKeyPem: ed.manifestKeyPem },
      }),
    ).toThrow(/EC private key/)

    // Invalid Apple ID rejected
    expect(() =>
      encodeReleaseBundle({
        ...apiKeyPayload,
        notary: { mode: 'apple-id', appleId: 'not an email', password: 'app-pass' },
      }),
    ).toThrow(/valid Apple ID/)
  })

  it('roundtrips --generate-manifest-key, --pack, --validate-env, and --restore for api-key and apple-id', async () => {
    const work = await makeTempDir()
    const devId = await createSyntheticDevIdP12(work)
    const manifestDir = join(work, 'manifest-keys')
    const notaryKeyFile = join(work, 'AuthKey.p8')
    await writeFile(notaryKeyFile, makeEcPrivatePem(), { mode: 0o600 })

    const genOut = JSON.parse(
      runCli(signingScriptPath, ['--generate-manifest-key', '--out-dir', manifestDir, '--json']) as string,
    )
    expect(genOut.manifestPublicKeySha256).toMatch(/^[a-f0-9]{64}$/u)
    if (process.platform !== 'win32') {
      expect((await stat(manifestDir)).mode & 0o777).toBe(0o700)
      expect((await stat(join(manifestDir, 'manifest.pem'))).mode & 0o777).toBe(0o600)
      expect((await stat(join(manifestDir, 'manifest.pub'))).mode & 0o777).toBe(0o644)
    }

    // Refuse overwrite on --generate-manifest-key
    expect(() => generateReleaseManifestKey({ outDir: manifestDir })).toThrow(/overwrite/i)

    // Pack api-key bundle
    const apiBundleFile = join(work, 'release-api.b64')
    const packStdout = runCli(signingScriptPath, [
      '--pack',
      '--p12',
      devId.p12Path,
      '--p12-password-file',
      devId.passFile,
      '--manifest-dir',
      manifestDir,
      '--notary-key-file',
      notaryKeyFile,
      '--notary-key-id',
      'AB12CD34EF',
      '--notary-issuer-id',
      ISSUER_UUID,
      '--out-file',
      apiBundleFile,
      '--json',
    ]) as string
    const packed = JSON.parse(packStdout)
    expect(packed).toMatchObject({
      identity: IDENTITY,
      teamId: TEAM_ID,
      fingerprint: devId.fingerprint,
      notaryMode: 'api-key',
    })
    expect(packStdout).not.toContain(devId.p12Pass)
    expect(packStdout).not.toContain('BEGIN')

    const apiBundleRaw = (await readFile(apiBundleFile, 'utf8')).trim()
    expect(apiBundleRaw).not.toContain('\n')
    expect(packStdout).not.toContain(apiBundleRaw)

    // Refuse overwrite on --pack without --force
    expect(() =>
      packReleaseSigningBundle({
        p12Path: devId.p12Path,
        p12PasswordFile: devId.passFile,
        manifestDir,
        outFile: apiBundleFile,
        notaryKeyFile,
        notaryKeyId: 'AB12CD34EF',
        notaryIssuerId: ISSUER_UUID,
      }),
    ).toThrow(/overwrite/i)

    // Refuse paths inside repo root
    expect(() =>
      generateReleaseManifestKey({ outDir: join(repoRoot, '.tmp-forbidden-release-keys') }),
    ).toThrow(/outside the repository root/)

    // Reject wrong .p12 password
    const wrongPassFile = join(work, 'wrong.pass')
    await writeFile(wrongPassFile, 'wrong-pass\n', { mode: 0o600 })
    expect(() =>
      packReleaseSigningBundle({
        p12Path: devId.p12Path,
        p12PasswordFile: wrongPassFile,
        manifestDir,
        outFile: join(work, 'should-not-exist.b64'),
        notaryKeyFile,
        notaryKeyId: 'AB12CD34EF',
        notaryIssuerId: ISSUER_UUID,
      }),
    ).toThrow(/OpenSSL failed/)

    // Validate env and restore api-key bundle
    const validated = JSON.parse(
      runCli(signingScriptPath, ['--validate-env', '--json'], {
        env: { ...process.env, [DEFAULT_RELEASE_ENV_NAME]: apiBundleRaw },
      }) as string,
    )
    expect(validated.teamId).toBe(TEAM_ID)
    expect(validated.fingerprint).toBe(devId.fingerprint)

    const restoredApiDir = join(work, 'restored-api')
    const restored = restoreReleaseSigningBundle({
      outDir: restoredApiDir,
      env: { [DEFAULT_RELEASE_ENV_NAME]: apiBundleRaw },
    })
    expect(restored.fingerprint).toBe(devId.fingerprint)
    if (process.platform !== 'win32') {
      expect((await stat(restoredApiDir)).mode & 0o777).toBe(0o700)
      for (const secretFile of ['code.p12', 'p12.pass', 'manifest.pem', 'notary-key.p8', 'metadata.json']) {
        expect((await stat(join(restoredApiDir, secretFile))).mode & 0o777).toBe(0o600)
      }
      for (const pubFile of ['cert.pem', 'manifest.pub']) {
        expect((await stat(join(restoredApiDir, pubFile))).mode & 0o777).toBe(0o644)
      }
    }
    const metaJson = JSON.parse(await readFile(join(restoredApiDir, 'metadata.json'), 'utf8'))
    expect(metaJson).toEqual({
      identity: IDENTITY,
      teamId: TEAM_ID,
      fingerprint: devId.fingerprint,
      notaryMode: 'api-key',
      notaryKeyId: 'AB12CD34EF',
      notaryIssuerId: ISSUER_UUID,
    })

    // Pack and restore apple-id bundle
    const applePassFile = join(work, 'apple.pass')
    await writeFile(applePassFile, 'app-pass\n', { mode: 0o600 })
    const appleBundleFile = join(work, 'release-apple.b64')
    packReleaseSigningBundle({
      p12Path: devId.p12Path,
      p12PasswordFile: devId.passFile,
      manifestDir,
      outFile: appleBundleFile,
      appleId: 'release@example.com',
      applePasswordFile: applePassFile,
    })
    const restoredAppleDir = join(work, 'restored-apple')
    restoreReleaseSigningBundle({
      outDir: restoredAppleDir,
      env: { [DEFAULT_RELEASE_ENV_NAME]: (await readFile(appleBundleFile, 'utf8')).trim() },
    })
    expect((await readFile(join(restoredAppleDir, 'notary-password.txt'), 'utf8')).trim()).toBe('app-pass')
    expect(JSON.parse(await readFile(join(restoredAppleDir, 'metadata.json'), 'utf8'))).toMatchObject({
      notaryMode: 'apple-id',
      appleId: 'release@example.com',
    })
  })
})

describe('macOS release manifest signer', () => {
  it('signs exact stdin bytes for release-1 and rejects wrong keyId or loose key permissions', async () => {
    const work = await makeTempDir()
    const keysDir = join(work, 'manifest')
    generateReleaseManifestKey({ outDir: keysDir })
    const keyPath = join(keysDir, 'manifest.pem')
    const pubPem = await readFile(join(keysDir, 'manifest.pub'), 'utf8')
    const payload = Buffer.from('{"schema":1,"channel":"release"}\n', 'utf8')

    const signature = runCli(manifestSignerPath, ['release-1'], {
      env: { ...process.env, AGH_CU_RELEASE_MANIFEST_KEY: keyPath },
      input: payload,
    }) as Buffer
    expect(signature.length).toBe(64)
    expect(verifyCrypto(null, payload, createPublicKey(pubPem), signature)).toBe(true)

    expect(() =>
      runCli(manifestSignerPath, ['local-1'], {
        env: { ...process.env, AGH_CU_RELEASE_MANIFEST_KEY: keyPath },
        input: payload,
      }),
    ).toThrow()

    if (process.platform !== 'win32') {
      await chmod(keyPath, 0o644)
      expect(() =>
        runCli(manifestSignerPath, ['release-1'], {
          env: { ...process.env, AGH_CU_RELEASE_MANIFEST_KEY: keyPath },
          input: payload,
        }),
      ).toThrow()
    }
  })
})

describe('macOS inside-out desktop signer planner and executor', () => {
  it('identifies Mach-O magics and excludes Java class files', () => {
    expect(isMachOBuffer(Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00]))).toBe(true)
    expect(isMachOBuffer(Buffer.from([0xfe, 0xed, 0xfa, 0xcf]))).toBe(true)
    expect(isMachOBuffer(Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02]))).toBe(true)
    // Java .class (version 61 = 0x3d)
    expect(isMachOBuffer(Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x3d]))).toBe(false)
    expect(isMachOBuffer(Buffer.from('plain text'))).toBe(false)
  })

  it('plans strict 4-phase inside-out signing without --deep, skipping symlinks, zips, and class files', async () => {
    const work = await makeTempDir()
    const appPath = join(work, 'Agnes Harness.app')
    const machO64 = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00])
    const machOFat = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02])
    const javaClass = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x3d])

    const nodeBin = join(appPath, 'Contents/Resources/node/node')
    const nativeAddon = join(appPath, 'Contents/Resources/runtime/addon.node')
    const dylib = join(appPath, 'Contents/Resources/runtime/libfoo.dylib')
    const rgBin = join(appPath, 'Contents/Resources/runtime/ripgrep/rg')
    const helperZip = join(
      appPath,
      'Contents/Resources/runtime/bundled-plugins/computer-use/native/agh-cu/darwin-arm64/helper.zip',
    )
    const classFile = join(appPath, 'Contents/Resources/runtime/Sample.class')
    const fwLib = join(appPath, 'Contents/Frameworks/Foo.framework/Versions/A/Libraries/libbar.dylib')
    const fwBin = join(appPath, 'Contents/Frameworks/Foo.framework/Versions/A/Foo')
    const fwDir = join(appPath, 'Contents/Frameworks/Foo.framework')
    const helperAppA = join(appPath, 'Contents/Frameworks/Agnes Harness Helper.app')
    const helperAppB = join(appPath, 'Contents/Frameworks/Agnes Harness Helper (Renderer).app')

    for (const file of [nodeBin, nativeAddon, dylib, rgBin, helperZip, classFile, fwLib, fwBin]) {
      await mkdir(resolve(file, '..'), { recursive: true })
    }
    await mkdir(join(helperAppA, 'Contents/MacOS'), { recursive: true })
    await mkdir(join(helperAppB, 'Contents/MacOS'), { recursive: true })

    await writeFile(nodeBin, machO64)
    await writeFile(nativeAddon, machO64)
    await writeFile(dylib, machOFat)
    await writeFile(rgBin, machO64)
    await writeFile(helperZip, machO64)
    await writeFile(classFile, javaClass)
    await writeFile(fwLib, machO64)
    await writeFile(fwBin, machO64)

    if (process.platform !== 'win32') {
      await symlink(rgBin, join(appPath, 'Contents/Resources/runtime/link-rg'))
      await symlink(fwBin, join(fwDir, 'Foo'))
    }

    const plan = planDesktopSigning(appPath)
    const paths = plan.items.map((item) => item.path)
    expect(paths).not.toContain(helperZip)
    expect(paths).not.toContain(classFile)
    expect(paths).not.toContain(join(appPath, 'Contents/Resources/runtime/link-rg'))
    expect(paths).not.toContain(join(fwDir, 'Foo'))

    // Verify monotonic phase order 1 -> 2 -> 3 -> 4
    const phases = plan.items.map((item) => item.phase)
    expect(phases).toEqual([...phases].sort((a, b) => a - b))
    expect(phases[0]).toBe(1)
    expect(phases.at(-1)).toBe(4)

    // Verify entitlements mapping
    const byPath = new Map(plan.items.map((item) => [item.path, item]))
    expect(byPath.get(nodeBin)).toEqual({ phase: 1, path: nodeBin, entitlements: 'node' })
    expect(byPath.get(rgBin)).toEqual({ phase: 1, path: rgBin, entitlements: 'none' })
    expect(byPath.get(nativeAddon)).toEqual({ phase: 1, path: nativeAddon, entitlements: 'none' })
    expect(byPath.get(dylib)).toEqual({ phase: 1, path: dylib, entitlements: 'none' })
    expect(byPath.get(fwLib)?.phase).toBe(2)
    expect(byPath.get(fwDir)?.phase).toBe(2)
    expect(paths.indexOf(fwLib)).toBeLessThan(paths.indexOf(fwBin))
    expect(paths.indexOf(fwBin)).toBeLessThan(paths.indexOf(fwDir))
    expect(byPath.get(helperAppA)).toEqual({ phase: 3, path: helperAppA, entitlements: 'app' })
    expect(byPath.get(helperAppB)).toEqual({ phase: 3, path: helperAppB, entitlements: 'app' })
    expect(byPath.get(appPath)).toEqual({ phase: 4, path: appPath, entitlements: 'app' })

    const calls: Array<{ bin: string; args: string[] }> = []
    signDesktopBundle(appPath, IDENTITY, {
      execFileSyncImpl: (bin: string, args: string[]) => {
        calls.push({ bin, args })
        return Buffer.alloc(0)
      },
    })
    expect(calls.length).toBe(plan.items.length)
    for (const call of calls) {
      expect(call.bin).toBe('/usr/bin/codesign')
      expect(call.args).not.toContain('--deep')
      expect(call.args).toContain('--timestamp')
      expect(call.args).toContain('runtime')
    }
    const nodeCall = calls.find((call) => call.args.at(-1) === nodeBin)
    expect(nodeCall?.args).toContain(DEFAULT_NODE_ENTITLEMENTS)
    const appCall = calls.find((call) => call.args.at(-1) === appPath)
    expect(appCall?.args).toContain(DEFAULT_APP_ENTITLEMENTS)
  })
})

describe('macOS release bundle verifier', () => {
  it('verifies .app and .dmg metadata, codesign, stapler, and spctl, and fails on mismatch', async () => {
    const work = await makeTempDir()
    const appPath = join(work, 'Agnes Harness.app')
    const dmgPath = join(work, 'Agnes-Harness-macos-arm64.dmg')
    const runtimeDir = join(appPath, 'Contents/Resources/runtime')
    const expectedFp = 'A'.repeat(40)
    await mkdir(runtimeDir, { recursive: true })
    await writeFile(
      join(runtimeDir, 'desktop-runtime.json'),
      JSON.stringify({ macCua: { channel: 'release', keyId: 'release-1', teamId: TEAM_ID } }),
    )
    await writeFile(dmgPath, 'synthetic-dmg')

    const mockRunner = vi.fn((command: string, args: string[]) => {
      if (command === '/usr/bin/codesign' && args[0] === '--display') {
        const isApp = args.at(-1) === appPath
        return {
          status: 0,
          stdout: '',
          stderr: [
            `Executable=${args.at(-1)}`,
            `Identifier=${isApp ? DESKTOP_BUNDLE_ID : 'Agnes-Harness-macos-arm64'}`,
            `CodeDirectory v=20500 size=100 flags=0x10000(${isApp ? 'runtime' : 'none'}) hashes=1`,
            `Authority=${IDENTITY}`,
            `Timestamp=Dec 28, 2026 at 10:00:00 AM`,
            `TeamIdentifier=${TEAM_ID}`,
          ].join('\n'),
        }
      }
      return { status: 0, stdout: 'validated', stderr: '' }
    })

    const result = verifyReleaseBundle({
      appPath,
      dmgPath,
      expectedTeamId: TEAM_ID,
      expectedFingerprint: expectedFp,
      platform: 'darwin',
      runCommand: mockRunner,
    })
    expect(result).toMatchObject({
      ok: true,
      channel: 'release',
      teamId: TEAM_ID,
      fingerprint: expectedFp,
      appPath,
      dmgPath,
    })
    expect(mockRunner).toHaveBeenCalledTimes(8)

    // Failure on wrong TeamIdentifier in codesign --display
    expect(() =>
      verifyReleaseBundle({
        appPath,
        expectedTeamId: TEAM_ID,
        expectedFingerprint: expectedFp,
        platform: 'darwin',
        runCommand: (command: string, args: string[]) => {
          if (command === '/usr/bin/codesign' && args[0] === '--display') {
            return {
              status: 0,
              stdout: '',
              stderr: `CodeDirectory flags=0x10000(runtime)\nAuthority=${IDENTITY}\nTimestamp=now\nTeamIdentifier=WRONG12345`,
            }
          }
          return { status: 0, stdout: '', stderr: '' }
        },
      }),
    ).toThrow(/TeamIdentifier/)

    // Failure on spctl rejection
    expect(() =>
      verifyReleaseBundle({
        appPath,
        dmgPath,
        expectedTeamId: TEAM_ID,
        expectedFingerprint: expectedFp,
        platform: 'darwin',
        runCommand: (command: string, args: string[]) => {
          if (command === '/usr/sbin/spctl') {
            return { status: 3, stdout: '', stderr: 'rejected' }
          }
          return mockRunner(command, args)
        },
      }),
    ).toThrow(/spctl assessment failed/)

    // Failure on runtime metadata teamId mismatch
    await writeFile(
      join(runtimeDir, 'desktop-runtime.json'),
      JSON.stringify({ macCua: { channel: 'release', keyId: 'release-1', teamId: 'OTHER99999' } }),
    )
    expect(() =>
      verifyReleaseBundle({
        appPath,
        expectedTeamId: TEAM_ID,
        expectedFingerprint: expectedFp,
        skipCodesign: true,
      }),
    ).toThrow(/does not match expected teamId/)
  })
})
