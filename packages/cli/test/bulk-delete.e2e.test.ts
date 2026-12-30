import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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

/** A model that asks once to remove a folder and then ends its turn. */
async function removingModel() {
  let requests = 0
  const server = createServer((request, response) => {
    request.resume()
    if (request.method !== 'POST') {
      response.setHeader('content-type', 'application/json')
      return void response.end('{"object":"list","data":[{"id":"m","object":"model"}]}')
    }
    response.setHeader('content-type', 'text/event-stream')
    const call = {
      index: 0,
      id: 'call-1',
      type: 'function',
      function: { name: 'shell', arguments: JSON.stringify({ command: 'rm -rf build' }) },
    }
    const choices = requests++
      ? [{ delta: { content: 'done' } }, { delta: {}, finish_reason: 'stop' }]
      : [{ delta: { tool_calls: [call] } }, { delta: {}, finish_reason: 'tool_calls' }]
    for (const choice of choices)
      response.write(
        `data: ${JSON.stringify({ id: 'r', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, ...choice }] })}\n\n`,
      )
    response.end('data: [DONE]\n\n')
  })
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }
}

it.skipIf(process.platform === 'win32').each([
  ['nobody can approve it, so the folder stays', [], true],
  ['--allow-bulk-delete lets it run', ['--allow-bulk-delete'], false],
] as const)(
  'a bulk deletion in a --standalone run: %s',
  async (_name, flags, stays) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'agh-bulk-delete-')))
    const home = join(root, 'home')
    const cwd = join(root, 'work')
    mkdirSync(home)
    mkdirSync(join(cwd, 'build'), { recursive: true })
    writeFileSync(join(cwd, 'build', 'one.o'), '')
    const { server, baseUrl } = await removingModel()
    try {
      await createConfigurationService({ home, profile: 'local-dev' }).save({
        providerId: 'openai-compatible',
        baseUrl,
        apiKey: 'synthetic',
        model: 'm',
        expectedRevision: 0,
      })
      const args = parseArgs([
        ...['-p', 'clean up', '--standalone', '--permission', 'full-access', '--cwd', cwd],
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
      const io = {
        stdin: Object.assign(Readable.from([]), { isTTY: true }),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        cwd,
      }
      try {
        await runPrint(booted, args, io)
      } finally {
        await booted.close()
      }
      expect(existsSync(join(cwd, 'build'))).toBe(stays)
    } finally {
      server.closeAllConnections()
      server.close()
      rmSync(root, { recursive: true, force: true })
    }
  },
  60_000,
)

it('--allow-bulk-delete is refused where a person could be asked', () => {
  const full = ['--permission', 'full-access']
  for (const argv of [
    ['--standalone', ...full, '--allow-bulk-delete'],
    ['-p', 'q', ...full, '--allow-bulk-delete'],
    ['-p', 'q', '--standalone', '--allow-bulk-delete'],
    ['-p', 'q', '--standalone', '--permission', 'workspace-write', '--allow-bulk-delete'],
  ])
    expect(() => parseArgs(argv), argv.join(' ')).toThrow('--allow-bulk-delete')
})
