// Apply the same runner-only stop hook to each isolated build, then restore the product source.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const arm = resolve(process.argv[2] ?? '.')
const file = join(arm, 'packages/daemon/src/supervisor/runtime.ts')
const source = readFileSync(file, 'utf8')
const marker = '    clients.idle.started()'
if (source.split(marker).length !== 2) throw new Error('Expected one supervisor startup hook')
const hook = `
    // This branch exists only in the disposable acceptance binaries.
    const nonce = process.env.AGNES_EVAL01_CLOSE_NONCE
    if (nonce && /^[a-f0-9]{32}$/.test(nonce)) {
      const { readFile, unlink, writeFile } = await import('node:fs/promises')
      const directory = join(ownerHome, 'eval01-control')
      const request = join(directory, nonce + '.request')
      const response = join(directory, nonce + '.response')
      let pending: Promise<void> | undefined
      const closeRequested = async () => {
        const requestText = await readFile(request, 'utf8').catch(() => undefined)
        if (!requestText) return
        await unlink(request)
        const { sessionId: key, waitForProvider } = JSON.parse(requestText)
        if (typeof key !== 'string' || !workers.registry.keys().includes(key)) return
        const worker = workers.pool.businessWorker()
        if (waitForProvider && !worker) return
        await workers.registry.close(key)
        let drained = !waitForProvider
        if (waitForProvider && worker) {
          const { setTimeout: sleep } = await import('node:timers/promises')
          const deadline = Date.now() + 75_000
          while (Date.now() < deadline && workers.pool.businessWorker()?.link === worker.link) {
            const selections = await worker.link.command('session.providerSelections', {}, { timeoutMs: 3000 })
            if (Array.isArray(selections) && !selections.some((row) =>
              row.kind === 'memory' && row.provider === 'eval01-memory' && row.sourcePackage === '@agh-eval01/memory'
            )) {
              drained = true
              break
            }
            await sleep(1000)
          }
        }
        await writeFile(response, JSON.stringify({ sessionId: key, drained }), { mode: 0o600 })
      }
      const timer = setInterval(() => {
        if (!pending) pending = closeRequested().catch(() => {}).finally(() => { pending = undefined })
      }, 100)
      timer.unref()
      lifetime.own({ dispose: async () => { clearInterval(timer); await pending } })
    }
`
try {
  writeFileSync(file, source.replace(marker, marker + hook))
  const run = spawnSync(
    process.execPath,
    ['tools/toolchain/run.mjs', '--filter', '@agnes/cli', 'build:local'],
    {
      cwd: arm,
      stdio: 'inherit',
    },
  )
  if (run.error) throw run.error
  process.exitCode = run.status ?? 1
} finally {
  writeFileSync(file, source)
}
