// Standalone T10 targets only. Never stage them in the native helper payload.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [mode, ...extra] = process.argv.slice(2)
assert(!extra.length && (mode === '--unsigned' || mode === '--signed'), 'Expected --unsigned or --signed')
const variants = ['A', 'B']
const identities = new Map()
if (mode === '--signed') {
  for (const variant of variants) {
    const identity = process.env[`AGH_CUA_FIXTURE_IDENTITY_${variant}`]?.toUpperCase()
    assert(identity && /^[0-9A-F]{40}$/u.test(identity), 'Expected a full test certificate fingerprint')
    identities.set(variant, identity)
  }
  assert(identities.get('A') !== identities.get('B'), 'Expected distinct fixture signing identities')
  assert(isAbsolute(process.env.AGH_CUA_FIXTURE_KEYCHAIN ?? ''), 'Expected a dedicated test keychain path')
}
assert.equal(process.platform, 'darwin', 'AppKit fixtures require macOS')
const source = fileURLToPath(new URL('../native/Sources/AGHComputerUse/Fixture.swift', import.meta.url))
const output = mkdtempSync(join(realpathSync(tmpdir()), 'agh-cua-fixtures-'))
const cache = join(output, 'module-cache')
// Keep the standalone entry point out of SwiftPM's helper source scan.
const main = join(cache, 'main.swift')
function build(variant) {
  const name = `AGH Fixture ${variant}`
  const id = `ai.agnes.cua.fixture.${variant.toLowerCase()}`
  const app = join(output, `${name}.app`)
  const contents = join(app, 'Contents')
  const bin = join(contents, 'MacOS', name)
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  writeFileSync(
    join(contents, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${id}</string>
  <key>CFBundleName</key><string>${name}</string>
  <key>CFBundleDisplayName</key><string>${name}</string>
  <key>CFBundleExecutable</key><string>${name}</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleLocalizations</key><array><string>en</string><string>zh-Hans</string></array>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
`,
  )
  // Apple Silicon's linker can ad hoc sign by default. Keep the unsigned
  // inspection path entirely separate from signing and keychain access.
  execFileSync(
    '/usr/bin/swiftc',
    [
      '-target',
      `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx14.0`,
      '-module-cache-path',
      cache,
      `-DAGH_CUA_FIXTURE_${variant}`,
      '-Xlinker',
      '-no_adhoc_codesign',
      source,
      main,
      '-o',
      bin,
    ],
    { stdio: 'inherit' },
  )
  if (mode === '--unsigned') {
    const commands = execFileSync('/usr/bin/otool', ['-l', bin], { encoding: 'utf8' })
    assert(!commands.includes('LC_CODE_SIGNATURE'), 'Expected an unsigned executable')
    return
  }
  const identity = identities.get(variant)
  const codesign = (args) => execFileSync('/usr/bin/codesign', args, { stdio: 'ignore', timeout: 60000 })
  try {
    codesign([
      '--sign',
      identity,
      '--keychain',
      process.env.AGH_CUA_FIXTURE_KEYCHAIN,
      '--identifier',
      id,
      '--options',
      'runtime',
      '--timestamp=none',
      app,
    ])
    codesign([
      '--verify',
      '--strict',
      '--all-architectures',
      '-R',
      `=anchor apple generic and identifier "${id}" and certificate leaf = H"${identity}"`,
      app,
    ])
  } catch {
    throw new Error(`Fixture ${variant} signing or pinned Apple identity verification failed`)
  }
}

try {
  mkdirSync(cache)
  writeFileSync(main, 'MainActor.assumeIsolated { FixtureEditor.main() }\n')
  for (const variant of variants) build(variant)
  rmSync(cache, { recursive: true, force: true })
  console.log(output)
} catch (error) {
  rmSync(output, { recursive: true, force: true })
  throw error
}
