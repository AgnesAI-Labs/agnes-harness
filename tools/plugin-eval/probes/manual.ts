import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { newRunBase, REAL_TMP, Root } from '../driver.ts'
import { Run } from '../harness.ts'

const base = newRunBase()
const userHome = process.env.AGNES_EVAL01_USER_HOME ?? join(REAL_TMP, 'ae01-userhome')
const diagnostics: boolean[] = []
const cleanup: boolean[] | null = process.platform === 'win32' ? null : []
const run = new Run(base, 'inspect-field', userHome)
try {
  await run.begin(false)
  for (const field of ['agnes.provides', 'agnes.bundles.bad.launch']) {
    const invalid = join(run.root.dir, field)
    cpSync(run.path('tool', 'v1'), invalid, { recursive: true })
    const file = join(invalid, 'package.json')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    if (field === 'agnes.provides') manifest.agnes.provides = ['invalid-kind']
    else manifest.agnes.bundles = { bad: { launch: { preset: 'default', label: { en: 'Bad launch' } } } }
    writeFileSync(file, JSON.stringify(manifest))
    const cli = await run.cli('inspect invalid plugin', ['plugins', 'inspect', invalid])
    const sdk = await run.root.connect()
    const receipt = await sdk.packages.inspect({
      source: { type: 'file', ref: 'file:' + invalid.replaceAll('\\', '/') },
      profile: 'local-dev',
      clientId: await sdk.clientId(),
      commandId: 'invalid-' + diagnostics.length,
    })
    const deadline = Date.now() + 15_000
    let named = false
    while (Date.now() < deadline) {
      const operation = await sdk.packages.operation.get(receipt)
      if (operation.state === 'failed') {
        named = operation.error?.diagnostics?.some((row) => row.field === field) ?? false
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    diagnostics.push(cli.code !== 0 && cli.stderr.includes(field) && named)
  }
} finally {
  await run.finish(false)
}
try {
  if (cleanup) {
    for (let index = 0; index < 2; index++) {
      const root = new Root(join(base, `long-${index}-${'a'.repeat(85)}`), 'socket-cleanup', userHome)
      try {
        await root.init()
        const started = await root.start()
        const socket = root.owner()?.socketPath
        const fallback = socket && dirname(socket)
        const short = Boolean(started.code === 0 && fallback?.includes('/tmp/agnes-') && existsSync(fallback))
        const stopped = await root.stop()
        cleanup.push(short && stopped.code === 0 && Boolean(fallback && !existsSync(fallback)))
      } finally {
        await root.dispose(false)
      }
    }
  }
} finally {
  rmSync(base, { recursive: true, force: true })
}
const result = { diagnostics, cleanup }
console.log(JSON.stringify(result))
if (process.env.PROBE_OUT) writeFileSync(process.env.PROBE_OUT, JSON.stringify(result) + '\n')
