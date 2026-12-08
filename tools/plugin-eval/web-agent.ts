import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { ENTRY, type Root } from './driver.ts'

export async function configureWebOrigin(root: Root): Promise<void> {
  const probe = createServer()
  const port = await new Promise<number>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      if (!address || typeof address === 'string') return reject(new Error('Missing loopback address'))
      probe.close((error) => (error ? reject(error) : resolve(address.port)))
    })
  })
  root.env.AGNES_WEB_ORIGIN = `http://127.0.0.1:${port}`
}

export async function launchWebAgent(root: Root, agent: string) {
  const origin = root.env.AGNES_WEB_ORIGIN
  if (!origin) throw new Error('Missing isolated Web origin')
  const child = spawn(process.execPath, [ENTRY, 'serve'], { cwd: root.ws, env: root.env, stdio: 'ignore' })
  const exited = new Promise<void>((resolve) => {
    child.once('close', () => resolve())
  })
  let error: Error | undefined
  child.once('error', (failure) => {
    error = failure
  })
  try {
    const deadline = Date.now() + 30_000
    while (
      !(await fetch(origin + '/healthz', { signal: AbortSignal.timeout(1000) }).catch(() => undefined))?.ok
    ) {
      if (error || child.exitCode !== null || Date.now() >= deadline)
        throw error ?? new Error('Isolated Web launcher was unavailable')
      await sleep(200)
    }
    const post = async (request: Record<string, unknown>) => {
      const reply = await fetch(origin + '/api/agents/launch', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ request }),
        signal: AbortSignal.timeout(30_000),
      })
      return { status: reply.status, body: await reply.json() }
    }
    const prepared = await post({ action: 'prepare', agent })
    if (prepared.status !== 200 || typeof prepared.body.launchTicket !== 'string')
      throw new Error(`Web launch review failed: HTTP ${prepared.status}`)
    const operationId = randomUUID()
    const started = await post({ action: 'start', launchTicket: prepared.body.launchTicket, operationId })
    const read = await post({ action: 'read', operationId })
    return {
      startStatus: started.status,
      state: read.body.state,
      code: read.body.code,
      subjects: read.body.subjects,
    }
  } finally {
    child.kill()
    if (!(await Promise.race([exited.then(() => true), sleep(5000, false, { ref: false })])))
      child.kill('SIGKILL')
    await exited
  }
}
