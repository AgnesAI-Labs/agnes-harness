import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach } from 'vitest'
import { createProxyRuntime } from '../lib/proxy.js'

const tmp: string[] = []
export const scratch = () => {
  const root = mkdtempSync(join(tmpdir(), 'eval-contract-'))
  tmp.push(root)
  return root
}
afterEach(() => {
  for (const root of tmp.splice(0)) rmSync(root, { recursive: true, force: true })
})
export function exchange(
  runtime: ReturnType<typeof createProxyRuntime>,
  taskId: string,
  body: object,
  token?: string | null,
) {
  const req = Object.assign(body instanceof Readable ? body : Readable.from([JSON.stringify(body)]), {
    method: 'POST',
    headers:
      token === null
        ? {}
        : { authorization: 'Bearer ' + (token ?? runtime.registerTask('test', taskId).credential) },
    url: '/run/test/' + taskId + '/v1/chat/completions',
  })
  const sink = {
    headersSent: false,
    writableEnded: false,
    bytes: 0,
    destroyed: false,
    status: 0,
    requestId: '',
    writeHead(status: number, headers?: Record<string, string>) {
      this.requestId = headers?.['x-request-id'] ?? ''
      this.status = status
      this.headersSent = true
      return this
    },
    write(chunk: Uint8Array) {
      this.bytes += chunk.length
    },
    end() {
      this.writableEnded = true
    },
    destroy() {
      this.destroyed = true
    },
  }
  return { done: runtime.handle(req as unknown as IncomingMessage, sink as unknown as ServerResponse), sink }
}
export function runtime(transport: typeof fetch, now = () => 0, captureControl = false) {
  const root = scratch()
  return createProxyRuntime(
    {
      transport,
      now,
      captureControl,
      maxConcurrency: 1,
      maxRetries: 2,
      usageLogPath: join(root, 'usage'),
      errorsLogPath: join(root, 'errors'),
    },
    'fixture',
  )
}
