import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const root = fileURLToPath(new URL('../', import.meta.url))
const source = join(root, 'native/Sources/AGHComputerUse/Fixture.swift')
const script = join(root, 'scripts/build-fixtures.mjs')

// No Launch Services, Desktop, keychain, input, or permission probes.
it.skipIf(process.platform !== 'darwin')(
  'rejects ambiguous and release fixture entry points',
  () => {
    const temp = mkdtempSync(join(tmpdir(), 'agh-fixture-check-'))
    try {
      const object = join(temp, 'release.o')
      execFileSync('/usr/bin/swiftc', [
        '-parse-as-library',
        '-DAGH_RELEASE',
        '-module-cache-path',
        temp,
        '-emit-object',
        source,
        '-o',
        object,
      ])
      expect(readFileSync(object).includes(Buffer.from('ai.agnes.cua.fixture.'))).toBe(false)
      expect(execFileSync('/usr/bin/nm', [object], { encoding: 'utf8' })).not.toMatch(/_main$|FixtureEditor/m)
      for (const flag of ['AGH_RELEASE', 'AGH_CUA_FIXTURE_B']) {
        const result = spawnSync(
          '/usr/bin/swiftc',
          [
            '-typecheck',
            '-parse-as-library',
            '-module-cache-path',
            temp,
            '-DAGH_CUA_FIXTURE_A',
            `-D${flag}`,
            source,
          ],
          { encoding: 'utf8' },
        )
        expect(result.status).toBe(1)
        expect(result.stderr).toContain('Choose exactly one standalone test fixture')
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  },
  60000,
)

it.skipIf(process.platform !== 'darwin')(
  'builds two unsigned standalone editors without helper commands or embedded signatures',
  () => {
    const temp = mkdtempSync(join(tmpdir(), 'agh-fixture-build-'))
    const env = { ...process.env, TMPDIR: temp }
    try {
      const dir = execFileSync(process.execPath, [script, '--unsigned'], { env, encoding: 'utf8' }).trim()
      const binaries: Buffer[] = []
      for (const variant of ['A', 'B']) {
        const name = `AGH Fixture ${variant}`
        const contents = join(dir, `${name}.app`, 'Contents')
        const info = JSON.parse(
          execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(contents, 'Info.plist')], {
            encoding: 'utf8',
          }),
        )
        expect(info).toMatchObject({
          CFBundleIdentifier: `ai.agnes.cua.fixture.${variant.toLowerCase()}`,
          CFBundleDisplayName: name,
          CFBundlePackageType: 'APPL',
          CFBundleExecutable: name,
        })
        const executable = join(contents, 'MacOS', name)
        expect(execFileSync('/usr/bin/otool', ['-l', executable], { encoding: 'utf8' })).not.toContain(
          'LC_CODE_SIGNATURE',
        )
        const bytes = readFileSync(executable)
        expect(bytes.includes(Buffer.from(info.CFBundleIdentifier))).toBe(true)
        for (const command of ['--serve-shared', '--sample-session', '--desktop-session', '--app-pair']) {
          expect(bytes.includes(Buffer.from(command))).toBe(false)
        }
        binaries.push(bytes)
      }
      expect(binaries[0]).not.toEqual(binaries[1])
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  },
  90000,
)

it('requires an explicit build choice and two distinct, pinned fixture identities', () => {
  for (const args of [[], ['--release'], ['--signed'], ['--unsigned', '--signed']]) {
    const result = spawnSync(process.execPath, [script, ...args], {
      env: {
        AGH_CUA_FIXTURE_IDENTITY_A: 'a'.repeat(40),
        AGH_CUA_FIXTURE_IDENTITY_B: 'A'.repeat(40),
        AGH_CUA_FIXTURE_KEYCHAIN: '/nonexistent/fixture.keychain-db',
      },
      encoding: 'utf8',
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(args[0] === '--signed' ? 'distinct' : 'Expected --unsigned or --signed')
  }
})
