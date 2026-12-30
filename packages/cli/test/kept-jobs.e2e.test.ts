import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { createConfigurationService } from '@agnes/host'
import { expect, it } from 'vitest'
import { sourceTranspileCache } from '../../daemon/test/source-transpile-cache.js'
import { parseArgs } from '../src/args.js'
import { bootLocal } from '../src/boot/local.js'
import { runPrint } from '../src/run-print.js'
import { TEST_LOCK } from './boot-host.js'

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A model that starts one background job and then never answers, so only the time limit ends the turn. */
async function silentModel() {
  let requests = 0
  const server = createServer((request, response) => {
    request.resume()
    if (request.method !== 'POST') {
      response.setHeader('content-type', 'application/json')
      return void response.end('{"object":"list","data":[{"id":"m","object":"model"}]}')
    }
    response.setHeader('content-type', 'text/event-stream')
    if (requests++) return void response.flushHeaders()
    const call = {
      index: 0,
      id: 'call-1',
      type: 'function',
      function: {
        name: 'shell',
        arguments: JSON.stringify({ command: 'echo $$ > job.pid; exec sleep 60', background: true }),
      },
    }
    for (const choice of [{ delta: { tool_calls: [call] } }, { delta: {}, finish_reason: 'tool_calls' }])
      response.write(
        `data: ${JSON.stringify({ id: 'r', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, ...choice }] })}\n\n`,
      )
    response.end('data: [DONE]\n\n')
  })
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }
}

// The turn never gets to list its job to the model, so without the flag the job goes with the Host.
it.skipIf(process.platform === 'win32').each([
  ['keeps the job of a turn its time limit ended', ['--keep-background-jobs'], true],
  ['stops it without the flag', [], false],
] as const)(
  '--standalone %s',
  async (_name, flags, kept) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'agh-kept-jobs-')))
    const home = join(root, 'home')
    const cwd = join(root, 'work')
    mkdirSync(home)
    mkdirSync(cwd)
    const { server, baseUrl } = await silentModel()
    await createConfigurationService({ home, profile: 'local-dev' }).save({
      providerId: 'openai-compatible',
      baseUrl,
      apiKey: 'synthetic',
      model: 'm',
      expectedRevision: 0,
    })
    let pid = 0
    try {
      const args = parseArgs([
        ...['-p', 'serve it', '--standalone', '--permission', 'full-access', '--timeout', '8', '--cwd', cwd],
        ...flags,
      ])
      const booted = await bootLocal(args, {
        env: { HOME: root, AGH_HOME: home },
        home,
        cwd,
        agnesVersion: '0.0.0',
        log: () => undefined,
        lock: TEST_LOCK,
        transpileCacheDir: sourceTranspileCache(),
      })
      const stderr = new PassThrough()
      let err = ''
      stderr.on('data', (chunk) => {
        err += String(chunk)
      })
      const io = {
        stdin: Object.assign(Readable.from([]), { isTTY: true }),
        stdout: new PassThrough(),
        stderr,
        cwd,
      }
      try {
        expect(await runPrint(booted, args, io), err).toBe(124)
        pid = Number(readFileSync(join(cwd, 'job.pid'), 'utf8'))
        expect(alive(pid)).toBe(true)
      } finally {
        await booted.close()
      }
      await expect.poll(() => alive(pid)).toBe(kept)
    } finally {
      if (pid && alive(pid)) process.kill(-pid, 'SIGKILL')
      server.closeAllConnections()
      server.close()
      rmSync(root, { recursive: true, force: true })
    }
  },
  60_000,
)
