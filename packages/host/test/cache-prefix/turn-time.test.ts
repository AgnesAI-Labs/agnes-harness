import { closeSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel } from '@agnes/ai/testkit'
import { operations as codeOperations } from '@agnes/code'
import { createPrivateDirectorySync, createPrivateFileSync } from '@agnes/system-node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type CapturedRequest,
  createTestHost,
  expectExtends,
  renderedParts,
  startWireCapture,
  type WireApi,
} from '../../testkit/index.js'

const baseDir = fileURLToPath(new URL('../../../base/', import.meta.url))
const apis: readonly WireApi[] = ['anthropic-messages', 'openai-completions', 'openai-responses']

function writeWireCredential(dataDir: string): string {
  const credentials = join(dataDir, 'credentials')
  createPrivateDirectorySync(credentials)
  createPrivateDirectorySync(join(credentials, 'test'))
  const file = createPrivateFileSync(join(credentials, 'test', 'wire'))
  try {
    writeFileSync(file, 'synthetic-wire-capture')
  } finally {
    closeSync(file)
  }
  return credentials
}

const LIMIT = 600_000
/** Seconds into the limit at the second and third request: 55 s and 45 s left, both in the window. */
const ELAPSED = [545, 555]

/** The request's conversation parts, in order. */
const messageParts = (request: CapturedRequest) =>
  renderedParts(request).filter((part) => /^(?:messages|input)\[\d+\]$/u.test(part.key))

afterEach(() => {
  vi.useRealTimers()
})

describe('a timed turn on the provider wire', () => {
  it.each(apis)(
    '%s sends the last minute\u2019s figures as history: each request repeats the whole one before it',
    async (api) => {
      const started = Date.now()
      vi.useFakeTimers({ toFake: ['Date'], now: started })
      const dataDir = mkdtempSync(join(tmpdir(), 'agnes-wire-turn-time-'))
      writeFileSync(join(dataDir, 'probe.txt'), 'fixture file body')
      const credentials = writeWireCredential(dataDir)
      let requests = 0
      const capture = await startWireCapture(() => {
        const elapsed = ELAPSED[requests++]
        if (elapsed !== undefined) vi.setSystemTime(started + elapsed * 1000)
        return requests < 3
          ? { toolCall: { name: 'read', args: { path: 'probe.txt' } } }
          : { text: 'fixture done' }
      })
      try {
        const baseUrl = capture.baseUrl(api)
        const model = fakeModel({ route: 'wire', id: 'fixture', api, baseUrl })
        const { host } = await createTestHost({
          dataDir,
          packageDirs: { '@agnes/base': baseDir },
          packages: { '@agnes/code': { operations: codeOperations } },
          disableSessionTitle: true,
          profileInputs: {
            user: {
              name: 'wire-turn-time',
              provider: {
                package: '@agnes/ai',
                routes: [
                  { route: 'wire', api, baseUrl, credentialRef: 'secret://test/wire', models: [model] },
                ],
              },
              adapters: { secrets: { kind: 'file', path: credentials } },
            },
          },
        })
        try {
          const session = await host.createSession({ cwd: dataDir })
          await session.enqueue('next-turn', {
            content: [{ type: 'text', text: 'Read probe.txt twice.' }],
            actor: session.d.actor,
            kind: 'prompt',
            timeLimitMs: LIMIT,
          })
          await expect(
            session.run({ until: 'turn-end', signal: new AbortController().signal }),
          ).resolves.toMatchObject({ reason: 'completed' })
          expect(capture.requests).toHaveLength(3)
          const [first, second, third] = capture.requests as [
            CapturedRequest,
            CapturedRequest,
            CapturedRequest,
          ]
          expect(first.raw).not.toContain('[turn time]')
          expect(messageParts(second).at(-1)?.bytes).toContain('about 50s left')
          expect(messageParts(third).at(-1)?.bytes).toContain('about 40s left')
          // The whole request is the next one's prefix, the figure included.
          expectExtends(first, second)
          expectExtends(second, third)
          if (api === 'anthropic-messages')
            for (const request of capture.requests) {
              // The figure is history, so the cache breakpoint may sit on it.
              const messages = (request.body as { messages: unknown[] }).messages
              expect(JSON.stringify(messages.at(-1))).toContain('cache_control')
            }
          // What went out on the wire is on the ledger.
          const written = (await session.scan({ type: 'user/message', limit: 100 })).filter((row) =>
            JSON.stringify(row.data).includes('[turn time]'),
          )
          expect(written).toHaveLength(2)
        } finally {
          await host.close()
        }
      } finally {
        await capture.close()
        rmSync(dataDir, { recursive: true, force: true })
      }
    },
  )
})
