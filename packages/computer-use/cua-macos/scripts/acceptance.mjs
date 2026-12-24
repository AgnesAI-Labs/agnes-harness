import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

assert.equal(process.platform, 'darwin', 'The AppKit acceptance suite requires a macOS desktop')
const root = fileURLToPath(new URL('../../../../', import.meta.url))
const mode = process.argv[2]
assert(process.argv.length <= 3 && [undefined, '--document', '--actions'].includes(mode))
const home = mkdtempSync(join(tmpdir(), 'agh-native-test-'))
function run(...args) {
  execFileSync(process.execPath, ['tools/toolchain/run.mjs', ...args], {
    cwd: root,
    env: { ...process.env, AGH_HOME: home, AGH_CUA_MACOS_LIVE: '1', AGH_CUA_NOTES_WRITE: '' },
    stdio: 'inherit',
  })
}
try {
  // Focused suites consume an already staged debug build. Only test:native rebuilds it.
  for (const step of mode ? ['verify'] : ['build:native', 'stage', 'verify']) {
    run('--filter', '@agnes/cua-macos', step, '--configuration', 'debug')
  }
  const document = 'packages/computer-use/computer-use/test/mac-install.e2e.test.ts'
  const matrix = 'packages/computer-use/cua/test/action-matrix.test.ts'
  const client = 'packages/computer-use/cua/test/native-client.test.ts'
  const paths = {
    '--document': [document, '-t', 'creates one isolated document'],
    '--actions': [
      matrix,
      client,
      document,
      'packages/computer-use/cua-macos/test/desktop.e2e.test.ts',
      'packages/computer-use/computer-use/test/mac-desktop.e2e.test.ts',
    ],
    full: [
      'packages/computer-use/cua-macos/test/',
      matrix,
      client,
      'packages/computer-use/computer-use/test/',
    ],
  }
  // Only one AppKit session may manipulate the fixture at a time.
  run('exec', 'vitest', 'run', ...paths[mode ?? 'full'], '--maxWorkers=1')
} finally {
  rmSync(home, { recursive: true, force: true })
}
