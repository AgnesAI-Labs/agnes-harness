import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { encodeIngestManifest, validateIngestAck } from '../src/ingest-contract.js'
import { usageRequest } from './fixtures/usage-records.js'

async function start(directory: string) {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(new URL('./fixtures/ingest-server.ts', import.meta.url)), directory],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  )
  let stderr = ''
  child.stderr?.on('data', (chunk) => {
    if (stderr.length < 4096) stderr += String(chunk)
  })
  const stop = async () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    const stopped = once(child, 'exit')
    child.kill('SIGKILL')
    await stopped
  }
  const port = await new Promise<number>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('fixtureStartupTimeout')), 10_000)
    child.once('message', (value) => {
      clearTimeout(timeout)
      if (value && typeof value === 'object' && 'port' in value && typeof value.port === 'number')
        resolve(value.port)
      else reject(new Error('fixtureStartupInvalid'))
    })
    child.once('exit', () => {
      clearTimeout(timeout)
      reject(new Error(`fixtureStartupFailed: ${stderr}`))
    })
    child.once('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
  }).catch(async (error) => {
    await stop()
    throw error
  })
  return {
    endpoint: `http://127.0.0.1:${port}/v1/observer/usage`,
    stop,
  }
}

it('preserves durable deduplication through a lost HTTP response and a real receiver-process restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agh-ingest-process-'))
  let server: Awaited<ReturnType<typeof start>> | undefined
  try {
    const request = usageRequest()
    const headers = {
      'content-type': 'application/x-ndjson',
      'x-agh-observer-manifest': encodeIngestManifest(request.manifest),
    }
    server = await start(directory)
    await expect(
      fetch(server.endpoint, {
        method: 'POST',
        headers: { ...headers, 'x-fixture-drop-response': '1' },
        body: new Uint8Array(request.body).buffer,
      }),
    ).rejects.toThrow()
    await server.stop()
    server = await start(directory)
    const original = request.records[1]
    if (!original) throw new Error('missingSyntheticRevision')
    const conflict = usageRequest([{ ...original, cost: { ...original.cost, usdMicros: 999 } }], 2)
    const refusal = await fetch(server.endpoint, {
      method: 'POST',
      headers: { ...headers, 'x-agh-observer-manifest': encodeIngestManifest(conflict.manifest) },
      body: new Uint8Array(conflict.body).buffer,
    })
    expect(refusal.status).toBe(409)
    expect(await refusal.json()).toEqual({ reason: 'identityConflict' })
    const retry = await fetch(server.endpoint, {
      method: 'POST',
      headers,
      body: new Uint8Array(request.body).buffer,
    })
    expect(retry.status).toBe(200)
    expect(validateIngestAck(request.manifest, await retry.text())).toMatchObject({ durable: true })
  } finally {
    await server?.stop()
    await rm(directory, { recursive: true, force: true })
  }
})
