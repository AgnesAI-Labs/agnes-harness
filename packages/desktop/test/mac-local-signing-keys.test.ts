import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BUNDLE_SCHEMA_VERSION,
  DEFAULT_ENV_NAME,
  DESKTOP_BUNDLE_ID,
  encodeSigningBundle,
  generateLocalSigningKeys,
  packLocalSigningKeys,
  parseCliArgs,
  parseSigningBundle,
  restoreLocalSigningKeys,
  SIGNING_FILES,
  validateSigningEnv,
  verifySignedAppBundle,
} from '../scripts/mac-local-signing-keys.mjs'

const scriptPath = fileURLToPath(new URL('../scripts/mac-local-signing-keys.mjs', import.meta.url))
const repoRoot = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const tempDirs: string[] = []

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'agh-mac-signing-test-'))
  tempDirs.push(dir)
  return dir
}

function runCli(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return execFileSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function readAllSigningFiles(dir: string) {
  const entries = await Promise.all(
    SIGNING_FILES.map(async (entry) => [entry.name, await readFile(join(dir, entry.name), 'utf8')] as const),
  )
  return Object.fromEntries(entries) as Record<string, string>
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('macOS fixed local signing keys script', () => {
  it('runs the full CLI lifecycle: generate -> pack -> validate-env -> restore -> verify-bundle', async () => {
    const work = await makeTempDir()
    const keysDir = join(work, 'keys')
    const bundleFile = join(work, 'bundle.b64')
    const restoredDir = join(work, 'restored')
    const fakeApp = join(work, 'Agnes Harness.app')

    const generated = JSON.parse(runCli(['--generate', '--out-dir', keysDir, '--json']))
    expect(generated.fingerprint).toMatch(/^[A-F0-9]{40}$/u)
    expect(generated.manifestPublicKeySha256).toMatch(/^[a-f0-9]{64}$/u)
    expect(generated.subject).toContain('CN=Agnes Harness Local Desktop')
    expect(generated.daysRemaining).toBeGreaterThanOrEqual(1824)
    expect(generated.expiringSoon).toBe(false)

    if (process.platform !== 'win32') {
      expect((await stat(keysDir)).mode & 0o777).toBe(0o700)
      for (const entry of SIGNING_FILES) {
        expect((await stat(join(keysDir, entry.name))).mode & 0o777).toBe(entry.mode)
      }
    }

    const packStdout = runCli(['--pack', '--dir', keysDir, '--out-file', bundleFile, '--json'])
    const packed = JSON.parse(packStdout)
    expect(packed.fingerprint).toBe(generated.fingerprint)
    expect(packed.manifestPublicKeySha256).toBe(generated.manifestPublicKeySha256)
    expect(packed.outFile).toBeTruthy()
    expect(packStdout).not.toContain('BEGIN')

    const bundleRaw = (await readFile(bundleFile, 'utf8')).trim()
    expect(bundleRaw).not.toContain('\n')
    expect(packStdout).not.toContain(bundleRaw)
    if (process.platform !== 'win32') {
      expect((await stat(bundleFile)).mode & 0o777).toBe(0o600)
    }

    const validated = JSON.parse(
      runCli(['--validate-env', '--json'], { ...process.env, [DEFAULT_ENV_NAME]: bundleRaw }),
    )
    expect(validated.fingerprint).toBe(generated.fingerprint)
    expect(validated.manifestPublicKeySha256).toBe(generated.manifestPublicKeySha256)
    expect(validated.expiringSoon).toBe(false)

    const restored = JSON.parse(
      runCli(['--restore', '--out-dir', restoredDir, '--json'], {
        ...process.env,
        [DEFAULT_ENV_NAME]: bundleRaw,
      }),
    )
    expect(restored.fingerprint).toBe(generated.fingerprint)
    if (process.platform !== 'win32') {
      expect((await stat(restoredDir)).mode & 0o777).toBe(0o700)
      for (const entry of SIGNING_FILES) {
        expect((await stat(join(restoredDir, entry.name))).mode & 0o777).toBe(entry.mode)
      }
    }

    const originalFiles = await readAllSigningFiles(keysDir)
    const restoredFiles = await readAllSigningFiles(restoredDir)
    expect(restoredFiles).toEqual(originalFiles)

    const runtimeDir = join(fakeApp, 'Contents', 'Resources', 'runtime')
    await mkdir(runtimeDir, { recursive: true })
    await writeFile(
      join(runtimeDir, 'desktop-runtime.json'),
      JSON.stringify({
        macCua: { channel: 'local', certificate: generated.fingerprint },
      }),
    )

    const verified = JSON.parse(
      runCli([
        '--verify-bundle',
        '--app',
        fakeApp,
        '--expected-fingerprint',
        generated.fingerprint,
        '--skip-codesign',
        '--json',
      ]),
    )
    expect(verified).toMatchObject({
      ok: true,
      channel: 'local',
      fingerprint: generated.fingerprint,
    })

    const codesignSpy = vi.fn()
    verifySignedAppBundle({
      appPath: fakeApp,
      expectedFingerprint: generated.fingerprint,
      platform: 'darwin',
      execFileSyncImpl: codesignSpy,
    })
    expect(codesignSpy).toHaveBeenCalledWith(
      '/usr/bin/codesign',
      [
        '--verify',
        '--strict',
        '--deep',
        '-R',
        `=identifier "${DESKTOP_BUNDLE_ID}" and certificate leaf = H"${generated.fingerprint}"`,
        fakeApp,
      ],
      { stdio: 'pipe' },
    )
  })

  it('rejects malformed bundles, missing files, and mismatched RSA or Ed25519 key pairs', async () => {
    const work = await makeTempDir()
    const keysA = join(work, 'keys-a')
    const keysB = join(work, 'keys-b')
    generateLocalSigningKeys({ outDir: keysA })
    generateLocalSigningKeys({ outDir: keysB })
    const filesA = await readAllSigningFiles(keysA)
    const filesB = await readAllSigningFiles(keysB)

    expect(() => parseSigningBundle('')).toThrow(/empty/i)
    expect(() => parseSigningBundle('not-valid-base64!!!')).toThrow(/base64/i)
    expect(() => parseSigningBundle(Buffer.from('{not-json', 'utf8').toString('base64'))).toThrow(/JSON/)
    expect(() =>
      parseSigningBundle(
        Buffer.from(JSON.stringify({ schemaVersion: 99, files: filesA }), 'utf8').toString('base64'),
      ),
    ).toThrow(/schemaVersion/)

    const missingPub = { ...filesA }
    delete missingPub['manifest.pub']
    expect(() =>
      parseSigningBundle(
        Buffer.from(
          JSON.stringify({ schemaVersion: BUNDLE_SCHEMA_VERSION, files: missingPub }),
          'utf8',
        ).toString('base64'),
      ),
    ).toThrow(/missing: manifest\.pub/)

    const mismatchedRsa = { ...filesA, 'cert.pem': filesB['cert.pem'] }
    expect(() => encodeSigningBundle(mismatchedRsa)).toThrow(/code\.pem.*cert\.pem/)

    const mismatchedEd25519 = { ...filesA, 'manifest.pub': filesB['manifest.pub'] }
    expect(() => encodeSigningBundle(mismatchedEd25519)).toThrow(/manifest\.pem.*manifest\.pub/)

    const extraFile = { ...filesA, 'extra.pem': filesA['cert.pem'] }
    expect(() => encodeSigningBundle(extraFile)).toThrow(/unexpected: extra\.pem/)

    const wrongAlgo = { ...filesA, 'code.pem': filesA['manifest.pem'] }
    expect(() => encodeSigningBundle(wrongAlgo)).toThrow(/must be an RSA private key/)

    const openssl =
      (process.platform === 'darwin'
        ? ['/opt/homebrew/opt/openssl@3/bin/openssl', '/usr/local/opt/openssl@3/bin/openssl'].find((p) =>
            existsSync(p),
          )
        : undefined) ?? 'openssl'

    const noEkuDir = join(work, 'no-eku')
    await mkdir(noEkuDir, { recursive: true })
    execFileSync(
      openssl,
      [
        'req',
        '-new',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-x509',
        '-days',
        '30',
        '-subj',
        '/CN=No Code Signing EKU',
        '-addext',
        'basicConstraints=critical,CA:false',
        '-addext',
        'keyUsage=critical,digitalSignature',
        '-keyout',
        join(noEkuDir, 'code.pem'),
        '-out',
        join(noEkuDir, 'cert.pem'),
      ],
      { stdio: 'pipe' },
    )
    const noEkuFiles = {
      ...filesA,
      'code.pem': await readFile(join(noEkuDir, 'code.pem'), 'utf8'),
      'cert.pem': await readFile(join(noEkuDir, 'cert.pem'), 'utf8'),
    }
    expect(() => encodeSigningBundle(noEkuFiles)).toThrow(/codeSigning extended key usage/)

    const caDir = join(work, 'ca-cert')
    await mkdir(caDir, { recursive: true })
    execFileSync(
      openssl,
      [
        'req',
        '-new',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-x509',
        '-days',
        '30',
        '-subj',
        '/CN=Invalid CA Cert',
        '-addext',
        'basicConstraints=critical,CA:true',
        '-addext',
        'keyUsage=critical,digitalSignature,keyCertSign',
        '-addext',
        'extendedKeyUsage=critical,codeSigning',
        '-keyout',
        join(caDir, 'code.pem'),
        '-out',
        join(caDir, 'cert.pem'),
      ],
      { stdio: 'pipe' },
    )
    const caFiles = {
      ...filesA,
      'code.pem': await readFile(join(caDir, 'code.pem'), 'utf8'),
      'cert.pem': await readFile(join(caDir, 'cert.pem'), 'utf8'),
    }
    expect(() => encodeSigningBundle(caFiles)).toThrow(/must not be a CA certificate/)

    const weakRsaDir = join(work, 'weak-rsa')
    await mkdir(weakRsaDir, { recursive: true })
    execFileSync(
      openssl,
      [
        'req',
        '-new',
        '-newkey',
        'rsa:1024',
        '-nodes',
        '-x509',
        '-days',
        '30',
        '-subj',
        '/CN=Weak RSA',
        '-addext',
        'basicConstraints=critical,CA:false',
        '-addext',
        'keyUsage=critical,digitalSignature',
        '-addext',
        'extendedKeyUsage=critical,codeSigning',
        '-keyout',
        join(weakRsaDir, 'code.pem'),
        '-out',
        join(weakRsaDir, 'cert.pem'),
      ],
      { stdio: 'pipe' },
    )
    const weakRsaFiles = {
      ...filesA,
      'code.pem': await readFile(join(weakRsaDir, 'code.pem'), 'utf8'),
      'cert.pem': await readFile(join(weakRsaDir, 'cert.pem'), 'utf8'),
    }
    expect(() => encodeSigningBundle(weakRsaFiles)).toThrow(/at least 2048 bits/)
  })

  it('rejects expired certificates and warns when fewer than 90 days remain', async () => {
    const work = await makeTempDir()
    const keysDir = join(work, 'keys')
    const generated = generateLocalSigningKeys({ outDir: keysDir, days: 30 })
    const files = await readAllSigningFiles(keysDir)
    const { bundleBase64 } = encodeSigningBundle(files, { warnDays: 90 })

    const validated = validateSigningEnv({
      env: { [DEFAULT_ENV_NAME]: bundleBase64 },
      warnDays: 90,
    })
    expect(validated.expiringSoon).toBe(true)
    expect(validated.daysRemaining).toBeLessThan(90)

    const validToMs = Date.parse(generated.validTo)
    expect(() => parseSigningBundle(bundleBase64, { now: new Date(validToMs + 60_000) })).toThrow(/expired/i)

    const validFromMs = Date.parse(generated.validFrom)
    expect(() => parseSigningBundle(bundleBase64, { now: new Date(validFromMs - 60_000) })).toThrow(
      /not yet valid/i,
    )

    const child = execFileSync(
      process.execPath,
      [
        '-e',
        `import { spawnSync } from 'node:child_process';
        const res = spawnSync(process.execPath, [${JSON.stringify(scriptPath)}, '--validate-env', '--json'], {
          env: { ...process.env, ${DEFAULT_ENV_NAME}: process.env.TEST_BUNDLE },
          encoding: 'utf8',
        });
        process.stdout.write(JSON.stringify({ status: res.status, stdout: res.stdout, stderr: res.stderr }));`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, TEST_BUNDLE: bundleBase64 },
      },
    )
    const parsed = JSON.parse(child)
    expect(parsed.status).toBe(0)
    expect(parsed.stderr).toContain('Warning:')
    expect(parsed.stderr).toContain(generated.fingerprint)
    expect(parsed.stderr).not.toContain(bundleBase64)
  })

  it('enforces external non-symlink paths and refuses to overwrite existing generated keys', async () => {
    const work = await makeTempDir()
    const keysDir = join(work, 'keys')
    generateLocalSigningKeys({ outDir: keysDir })
    const files = await readAllSigningFiles(keysDir)
    const { bundleBase64 } = encodeSigningBundle(files)

    expect(() => generateLocalSigningKeys({ outDir: keysDir })).toThrow(/overwrite/i)
    const existingBundle = join(work, 'existing.b64')
    await writeFile(existingBundle, 'preexisting\n', { mode: 0o644 })
    expect(() => packLocalSigningKeys({ dir: keysDir, outFile: existingBundle })).toThrow(/overwrite/i)

    expect(() => generateLocalSigningKeys({ outDir: join(repoRoot, '.tmp-forbidden-keys') })).toThrow(
      /outside the repository root/,
    )
    expect(() =>
      packLocalSigningKeys({ dir: keysDir, outFile: join(repoRoot, '.tmp-forbidden-bundle.b64') }),
    ).toThrow(/outside the repository root/)
    expect(() =>
      restoreLocalSigningKeys({
        outDir: join(repoRoot, '.tmp-forbidden-restore'),
        env: { [DEFAULT_ENV_NAME]: bundleBase64 },
      }),
    ).toThrow(/outside the repository root/)
    expect(() => generateLocalSigningKeys({ outDir: 'relative/keys' })).toThrow(/absolute/)

    if (process.platform !== 'win32') {
      const symlinkTarget = join(work, 'target-dir')
      await mkdir(symlinkTarget, { recursive: true })
      const symlinkDir = join(work, 'link-dir')
      await symlink(symlinkTarget, symlinkDir)
      expect(() =>
        restoreLocalSigningKeys({
          outDir: symlinkDir,
          env: { [DEFAULT_ENV_NAME]: bundleBase64 },
        }),
      ).toThrow(/symlink/)
      expect(() =>
        restoreLocalSigningKeys({
          outDir: `${symlinkDir}/`,
          env: { [DEFAULT_ENV_NAME]: bundleBase64 },
        }),
      ).toThrow(/symlink/)
      expect(() =>
        packLocalSigningKeys({
          dir: `${symlinkDir}/`,
          outFile: join(work, 'from-symlink.b64'),
        }),
      ).toThrow(/non-symlink directory/)

      const badRestoreDir = join(work, 'bad-restore-dir')
      await mkdir(badRestoreDir, { recursive: true })
      await symlink(join(keysDir, 'code.pem'), join(badRestoreDir, 'code.pem'))
      expect(() =>
        restoreLocalSigningKeys({
          outDir: badRestoreDir,
          env: { [DEFAULT_ENV_NAME]: bundleBase64 },
        }),
      ).toThrow(/non-regular path "code\.pem"/)

      const badSourceDir = join(work, 'bad-source-dir')
      await mkdir(badSourceDir, { recursive: true })
      await symlink(join(keysDir, 'code.pem'), join(badSourceDir, 'code.pem'))
      expect(() =>
        packLocalSigningKeys({
          dir: badSourceDir,
          outFile: join(work, 'from-symlink-file.b64'),
        }),
      ).toThrow(/Missing or invalid signing file "code\.pem"/)

      const repoLink = join(work, 'link-to-repo')
      await symlink(repoRoot, repoLink)
      expect(() =>
        restoreLocalSigningKeys({
          outDir: join(repoLink, '.tmp-sneaky'),
          env: { [DEFAULT_ENV_NAME]: bundleBase64 },
        }),
      ).toThrow(/outside the repository root/)
    }
  })

  it('rejects malformed CLI integer flags, invalid warnDays before side effects, and non-darwin codesign', async () => {
    for (const badDays of ['30days', '-1', '1.5', 'abc']) {
      expect(() => parseCliArgs(['--generate', '--out-dir', '/tmp/unused', '--days', badDays])).toThrow(
        /Invalid value for --days/,
      )
    }
    for (const badWarn of ['90days', '-5', '1.5', 'abc']) {
      expect(() => parseCliArgs(['--validate-env', '--warn-days', badWarn])).toThrow(
        /Invalid value for --warn-days/,
      )
    }

    const work = await makeTempDir()
    const untouchedDir = join(work, 'must-not-be-created')
    expect(() => generateLocalSigningKeys({ outDir: untouchedDir, warnDays: -1 })).toThrow(/Invalid warnDays/)
    expect(existsSync(untouchedDir)).toBe(false)
    expect(() => validateSigningEnv({ env: { [DEFAULT_ENV_NAME]: 'unused' }, warnDays: Number.NaN })).toThrow(
      /Invalid warnDays/,
    )

    const fakeApp = join(work, 'Agnes Harness.app')
    const runtimeDir = join(fakeApp, 'Contents', 'Resources', 'runtime')
    await mkdir(runtimeDir, { recursive: true })
    const expectedFp = 'A'.repeat(40)
    await writeFile(
      join(runtimeDir, 'desktop-runtime.json'),
      JSON.stringify({ macCua: { channel: 'local', certificate: expectedFp } }),
    )
    expect(() =>
      verifySignedAppBundle({
        appPath: fakeApp,
        expectedFingerprint: expectedFp,
        platform: 'linux',
        skipCodesign: false,
      }),
    ).toThrow(/codesign verification requires macOS/)
  })

  it('rejects mismatched fingerprint or channel in --verify-bundle', async () => {
    const work = await makeTempDir()
    const fakeApp = join(work, 'Agnes Harness.app')
    const runtimeDir = join(fakeApp, 'Contents', 'Resources', 'runtime')
    await mkdir(runtimeDir, { recursive: true })

    const expectedFp = 'A'.repeat(40)
    const wrongFp = 'B'.repeat(40)

    await writeFile(
      join(runtimeDir, 'desktop-runtime.json'),
      JSON.stringify({ macCua: { channel: 'local', certificate: wrongFp } }),
    )
    expect(() =>
      verifySignedAppBundle({ appPath: fakeApp, expectedFingerprint: expectedFp, skipCodesign: true }),
    ).toThrow(/does not match expected fingerprint/)

    await writeFile(
      join(runtimeDir, 'desktop-runtime.json'),
      JSON.stringify({ macCua: { channel: 'release', certificate: expectedFp } }),
    )
    expect(() =>
      verifySignedAppBundle({ appPath: fakeApp, expectedFingerprint: expectedFp, skipCodesign: true }),
    ).toThrow(/Expected macCua\.channel to be "local"/)

    expect(() =>
      verifySignedAppBundle({ appPath: fakeApp, expectedFingerprint: 'not-a-sha1', skipCodesign: true }),
    ).toThrow(/40-character uppercase hex/)
  })
})
