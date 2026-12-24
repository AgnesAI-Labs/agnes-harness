import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { require as requireTs } from 'tsx/cjs/api'
import { runtimeDigest, triple, verifyDebug } from './artifact.mjs'

assert.equal(process.platform, 'darwin', 'The AppKit acceptance suite requires a macOS desktop')
const root = fileURLToPath(new URL('../../../../', import.meta.url))
const mode = process.argv[2]
assert(process.argv.length <= 3 && [undefined, '--document', '--actions', '--26m'].includes(mode))

// The CLI chat test adds a temporary owner to an existing signed installation.
// Refuse a missing or mismatched candidate before running any registration command.
function signedCandidate() {
  const payload = verifyDebug()
  assert(payload.debugIdentity, '26M requires a fixed debug signing identity')
  const cli = join(root, 'packages/cli/dist/local')
  const manifest = JSON.parse(readFileSync(join(cli, 'mac-development-runtime.json'), 'utf8'))
  assert.equal(manifest.platform, 'darwin')
  assert.equal(manifest.arch, process.arch)
  assert.equal(manifest.nodeVersion, process.version)
  assert.equal(manifest.runtimeId, runtimeDigest(cli))
  const archive = readFileSync(join(cli, 'native/agh-cu', triple, 'helper.zip'))
  assert(archive.equals(Buffer.from(payload.archive, 'base64')), 'CLI and staged debug helper differ')
  const { paired, verifyApp } = requireTs('../../computer-use/src/runtime/mac-pair.ts', import.meta.url)
  const { readRegistry } = requireTs('../../computer-use/src/runtime/mac-registry.ts', import.meta.url)
  const { name } = requireTs('../../computer-use/src/runtime/mac-files.ts', import.meta.url)
  const { homedir } = userInfo()
  const pair = paired(payload)
  function snapshot() {
    const entry = readRegistry(homedir, 'debug')
    assert(entry?.owners.length && entry.current && !entry.pending, 'Expected a managed debug installation')
    assert.equal(entry.current.digest, pair.digest)
    assert.equal(entry.current.root, verifyApp(join(homedir, 'Applications', name), pair))
    assert(isDeepStrictEqual(entry.current.debug, pair.debug), 'Registered signing identity or files differ')
    return entry
  }
  const before = snapshot()
  return () => {
    const after = snapshot()
    assert(isDeepStrictEqual({ ...after, revision: before.revision }, before), '26M registration changed')
    assert.equal(after.revision, before.revision + 2, 'Expected one temporary CLI registration and removal')
  }
}

const home = mkdtempSync(join(tmpdir(), 'agh-native-test-'))
function run(...args) {
  execFileSync(process.execPath, ['tools/toolchain/run.mjs', ...args], {
    cwd: root,
    env: {
      ...process.env,
      AGH_HOME: home,
      AGH_CUA_MACOS_LIVE: '1',
      AGH_CUA_MACOS_CHAT: mode === '--26m' ? '1' : '',
      AGH_CUA_NOTES_WRITE: '',
    },
    stdio: 'inherit',
  })
}
try {
  // Focused suites consume an already staged debug build. Only test:native rebuilds it.
  for (const step of mode ? ['verify'] : ['build:native', 'stage', 'verify']) {
    run('--filter', '@agnes/cua-macos', step, '--configuration', 'debug')
  }
  const document = 'packages/computer-use/cua-macos/test/install.e2e.test.ts'
  const matrix = 'packages/computer-use/cua/test/action-matrix.test.ts'
  const client = 'packages/computer-use/cua/test/native-client.test.ts'
  const paths = {
    '--26m': [
      'packages/cli/test/mac-native-chat.e2e.test.ts',
      'packages/computer-use/computer-use/test/platforms/macos/desktop.e2e.test.ts',
      'packages/computer-use/computer-use/test/platforms/macos/summary.e2e.test.ts',
      '--retry=0',
    ],
    '--document': [
      document,
      '-t',
      '^creates one isolated document and verifies its text through the signed helper$',
    ],
    '--actions': [
      matrix,
      client,
      document,
      'packages/computer-use/cua-macos/test/desktop.e2e.test.ts',
      'packages/computer-use/computer-use/test/platforms/macos/desktop.e2e.test.ts',
    ],
    full: [
      'packages/computer-use/cua-macos/test/',
      matrix,
      client,
      'packages/computer-use/computer-use/test/',
    ],
  }
  // Only one AppKit session may manipulate the fixture at a time.
  const checkOwners = mode === '--26m' ? signedCandidate() : undefined
  try {
    run('exec', 'vitest', 'run', ...paths[mode ?? 'full'], '--maxWorkers=1')
  } finally {
    checkOwners?.()
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
