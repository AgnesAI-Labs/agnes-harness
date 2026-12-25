import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const matrix = 'packages/computer-use/cua/test/action-matrix.test.ts'
const client = 'packages/computer-use/cua/test/native-client.test.ts'
const document = 'packages/computer-use/cua-macos/test/install.e2e.test.ts'
const portable = [
  'packages/computer-use/cua-contract/test/wire.test.ts',
  'packages/computer-use/cua/test/tool.test.ts',
  'packages/computer-use/computer-use/test/desktop.test.ts',
  'packages/computer-use/cua-macos/test/acceptance.test.ts',
  'packages/computer-use/cua/test/protocol.test.ts',
  matrix,
  client,
  'packages/computer-use/computer-use/test/connection.test.ts',
  'packages/computer-use/computer-use/test/method-review.test.ts',
  'packages/computer-use/computer-use/test/packaged.test.ts',
  'packages/computer-use/computer-use/test/boundaries.test.ts',
  'packages/desktop/test/computer-session.e2e.test.ts',
  'packages/computer-use/cua-windows/test/protocol.test.ts',
]

// Keep the 26M-B suites in the same isolated run as the extended vectors.
// Only portable fixtures belong here. No build, signing or desktop setup.
const chain = [
  ...portable,
  ...[
    'cua-testkit/test/model-a',
    'cua-testkit/test/provider',
    'cua-testkit/test/replay',
    'cua/test/action-schema',
    'cua/test/operations',
    'cua/test/receipts',
    'cua/test/runtime',
    'cua/test/targets',
    'computer-use/test/body-review',
    'computer-use/test/catalog',
    'computer-use/test/interaction-review',
    'computer-use/test/receipt-chain',
    'computer-use/test/state-page-delivery',
    'computer-use/test/runtime/element-review',
    'computer-use/test/runtime/input',
    'computer-use/test/runtime/pointer',
    'computer-use/test/runtime/recovery',
    'computer-use/test/runtime/vision',
    'computer-use/test/platforms/macos/device',
    'computer-use/test/platforms/macos/launch',
    'computer-use/test/platforms/macos/review',
    'computer-use/test/platforms/macos/selection',
  ].map((name) => `packages/computer-use/${name}.test.ts`),
]

function verifyChain(files, report) {
  const { testResults } = JSON.parse(readFileSync(report, 'utf8'))
  const expected = new Set(files)
  for (const { name, status, assertionResults } of testResults) {
    assert(expected.delete(name), `47C unexpected suite: ${name}`)
    assert(status === 'passed' && assertionResults.length > 0, `47C incomplete suite: ${name}`)
    for (const result of assertionResults)
      assert.equal(result.status, 'passed', `47C incomplete test in ${name}: ${result.fullName}`)
  }
  assert(!expected.size, `47C missing suites: ${[...expected].join(', ')}`)
}

const actions = {
  '--26m-c': [
    'packages/cli/test/mac-native-chat.e2e.test.ts',
    'packages/computer-use/computer-use/test/platforms/macos/desktop.e2e.test.ts',
    'packages/computer-use/computer-use/test/platforms/macos/summary.e2e.test.ts',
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
  full: ['packages/computer-use/cua-macos/test/', matrix, client, 'packages/computer-use/computer-use/test/'],
}

// Only the signed lanes load the artifact verifier. A uses an existing owner.
// The C chat fixture adds and then removes one temporary owner.
async function signedCandidate(owner) {
  const { runtimeDigest, triple, verifyDebug } = await import('./artifact.mjs')
  const { require: requireTs } = await import('tsx/cjs/api')
  const payload = verifyDebug()
  assert(payload.debugIdentity, '26M requires a fixed debug signing identity')
  const cli = join(root, 'packages/cli/dist/local')
  const manifest = JSON.parse(readFileSync(join(cli, 'mac-development-runtime.json'), 'utf8'))
  assert.equal(manifest.platform, 'darwin')
  assert.equal(manifest.arch, process.arch)
  assert.equal(manifest.nodeVersion, process.version)
  assert.equal(manifest.runtimeId, runtimeDigest(cli))
  const archive = readFileSync(join(cli, 'bundled-plugins/computer-use/native/agh-cu', triple, 'helper.zip'))
  assert(archive.equals(Buffer.from(payload.archive, 'base64')), 'CLI and staged debug helper differ')
  const { paired, verifyApp } = requireTs('../src/pair.ts', import.meta.url)
  const { ownerRef, readRegistry } = requireTs('../src/registry.ts', import.meta.url)
  const { name } = requireTs('../src/files.ts', import.meta.url)
  const { homedir } = userInfo()
  const pair = paired(payload)
  const app = join(homedir, 'Applications', name)
  function snapshot() {
    const entry = readRegistry(homedir, 'debug')
    assert(entry?.owners.length && entry.current && !entry.pending, 'Expected a managed debug installation')
    assert.equal(entry.current.digest, pair.digest)
    assert.equal(entry.current.build, pair.manifest.helperBuild)
    assert.equal(entry.current.sequence, pair.manifest.releaseSequence)
    assert.equal(entry.current.root, verifyApp(app, pair))
    assert(isDeepStrictEqual(entry.current.debug, pair.debug), 'Registered signing identity or files differ')
    return entry
  }
  const before = snapshot()
  if (owner) assert(before.owners.includes(ownerRef(owner)), '26M-A requires an existing registered profile')
  return {
    cli: join(cli, 'agnes.mjs'),
    app,
    helperBuild: pair.manifest.helperBuild,
    checkOwners() {
      const after = snapshot()
      if (owner) {
        assert(isDeepStrictEqual(after, before), '26M-A registration changed')
        return
      }
      assert(isDeepStrictEqual({ ...after, revision: before.revision }, before), '26M-C registration changed')
      assert.equal(after.revision, before.revision + 2, 'Expected one temporary CLI registration and removal')
    },
  }
}

async function checkStatus(home, env) {
  // A fresh AGH_HOME has no registration. Keep the caller's explicit owner
  // scope only for status, with a private HOME and no Desktop/daemon context.
  assert(env.AGH_HOME && isAbsolute(env.AGH_HOME), 'Set AGH_HOME to an existing isolated registration')
  const owner = { home: env.AGH_HOME, profile: env.AGNES_PROFILE || 'local-dev' }
  const candidate = await signedCandidate(owner)
  try {
    const result = execFileSync(process.execPath, [candidate.cli, 'computer-use', 'status', '--json'], {
      cwd: home,
      env: {
        PATH: env.PATH,
        HOME: home,
        AGH_HOME: owner.home,
        AGNES_PROFILE: owner.profile,
        AGH_TELEMETRY_DISABLED: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 45000,
      maxBuffer: 65536,
    })
    const status = JSON.parse(result)
    assert(
      status.installed === true &&
        status.channel === 'debug' &&
        status.app === candidate.app &&
        status.helperBuild === candidate.helperBuild &&
        status.connection === 'verified' &&
        status.available === true &&
        status.locked === false &&
        (status.inputIsolated === undefined || status.inputIsolated === false) &&
        status.permissions?.accessibility === true &&
        status.permissions?.screenRecording === true &&
        status.ready === true,
      '26M-A requires a verified, unlocked, ready helper with Accessibility and Screen Recording',
    )
  } finally {
    candidate.checkOwners()
  }
}

export async function acceptance(args, env, platform) {
  const [mode] = args
  assert(
    args.length <= 1 &&
      [undefined, '--26m', '--26m-b', '--26m-a', '--26m-c', '--document', '--actions', '--47c'].includes(
        mode,
      ),
    'Unknown Computer Use acceptance mode',
  )
  const extended = mode === '--47c'
  const simulated = extended || mode === '--26m' || mode === '--26m-b'
  if (!simulated) {
    if (mode !== '--26m-a')
      assert(env.AGH_CUA_MACOS_ACTIONS === '1', 'Native actions require AGH_CUA_MACOS_ACTIONS=1')
    assert.equal(platform, 'darwin', 'The signed acceptance suite requires a Mac')
  }

  const home = mkdtempSync(join(tmpdir(), 'agh-native-test-'))
  try {
    if (mode === '--26m-a') return await checkStatus(home, env)

    const child = { ...env }
    for (const key of Object.keys(child)) {
      if (
        /^AGH_CUA_/i.test(key) ||
        (simulated && /^(AGH_CU_|AGH_HOME$|AGNES_PROFILE$|AGH_DESKTOP_CHILD$)/i.test(key))
      )
        delete child[key]
    }
    child.AGH_HOME = home
    child.AGH_TELEMETRY_DISABLED = '1'
    function run(...argv) {
      execFileSync(process.execPath, ['tools/toolchain/run.mjs', ...argv], {
        cwd: root,
        env: child,
        stdio: 'inherit',
      })
    }
    if (simulated) {
      // The repository's default global setup builds native/plugin payloads.
      // Use only the explicit mock suites and fail if even one file is missing.
      const report = join(home, '47c.json')
      const files = (extended ? chain : portable).map((path) => join(root, path))
      for (const file of files)
        assert(lstatSync(file).isFile(), extended ? 'Missing 47C test' : 'Missing 26M-B test')
      run(
        'exec',
        'vitest',
        'run',
        ...files,
        '--root',
        'packages',
        '--reporter=default',
        ...(extended ? ['--reporter=json', `--outputFile.json=${report}`] : []),
        `--reporter=${join(root, 'tools/guards/src/zero-test-reporter.mjs')}`,
        '--testTimeout=15000',
        '--retry=0',
        '--maxWorkers=1',
      )
      if (extended) verifyChain(files, report)
      return
    }

    // Only the explicitly opted-in, no-argument test:native rebuilds the fixture.
    for (const step of mode ? ['verify'] : ['build:native', 'stage', 'verify']) {
      run('--filter', '@agnes/cua-macos', step, '--configuration', 'debug')
    }
    const candidate = mode === '--26m-c' ? await signedCandidate() : undefined
    child.AGH_CUA_MACOS_ACTIONS = '1'
    child.AGH_CUA_MACOS_LIVE = '1'
    if (candidate) child.AGH_CUA_MACOS_CHAT = '1'
    try {
      run('exec', 'vitest', 'run', ...actions[mode ?? 'full'], '--retry=0', '--maxWorkers=1')
    } finally {
      candidate?.checkOwners()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

if (import.meta.main) await acceptance(process.argv.slice(2), process.env, process.platform)
