import { closeSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel } from '@agnes/ai/testkit'
import { operations as codeOperations } from '@agnes/code'
import { createPrivateDirectorySync, createPrivateFileSync } from '@agnes/system-node'
import { describe, expect, it } from 'vitest'
import { askSideQuestion } from '../../src/runtime/sessions/session-side-question.js'
import {
  createTestHost,
  expectExtends,
  runOnce,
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

describe('real provider wire prefix baseline', () => {
  it.each(apis)(
    '%s keeps tools, system and prior messages on normal turns and private side questions',
    async (api) => {
      const dataDir = mkdtempSync(join(tmpdir(), 'agnes-wire-prefix-'))
      const credentials = writeWireCredential(dataDir)
      let notify!: () => void, release!: () => void
      const started = new Promise<void>((resolve) => {
        notify = resolve
      })
      const finish = new Promise<void>((resolve) => {
        release = resolve
      })
      let holdNext = false
      const capture = await startWireCapture(async () => {
        if (holdNext) {
          holdNext = false
          notify()
          await finish
        }
        return { text: 'fixture reply' }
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
              name: 'wire-prefix',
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
          const sameKey: boolean[] = []
          const infer = session.d.provider.infer.bind(session.d.provider)
          session.d.provider.infer = (request, options) => {
            sameKey.push(request.sessionKey === session.key)
            return infer(request, options)
          }
          for (const prompt of ['First question', 'Second question']) {
            await session.enqueue('next-turn', {
              content: [{ type: 'text', text: prompt }],
              actor: session.d.actor,
              kind: 'prompt',
            })
            await expect(
              session.run({ until: 'turn-end', signal: new AbortController().signal }),
            ).resolves.toMatchObject({ reason: 'completed' })
          }
          expect(capture.requests).toHaveLength(2)
          const first = capture.requests[0]
          const second = capture.requests[1]
          if (!first || !second) throw new Error('missing loopback request')
          expectExtends(first, second)
          const before = session.lastSeq
          for (const prompt of ['Private aside', 'Another aside']) {
            await expect(askSideQuestion(session, prompt)).resolves.toMatchObject({ text: 'fixture reply' })
            const side = capture.requests.at(-1)
            if (!side) throw new Error('missing side request')
            expectExtends(second, side, { throughMessage: 1 })
            expect(side.raw.includes(prompt)).toBe(true)
            expect(side.raw.includes('You cannot call tools')).toBe(true)
          }
          expect(sameKey).toEqual([true, true, true, true])
          const rows = await session.scan({ fromSeq: before + 1, limit: 100 })
          expect(rows.map((r) => r.type)).toEqual(['cost/ledger', 'cost/ledger'])
          for (const row of rows) expect(row.data).toMatchObject({ purpose: 'side-call' })
          expect(JSON.stringify(rows).includes('aside')).toBe(false)
          // A real inbox records the prompt *before* turn/start. A side question can
          // reuse the prefix during inference but must stop at the previous turn/end.
          await session.enqueue('next-turn', {
            content: [{ type: 'text', text: 'Unfinished main question' }],
            actor: session.d.actor,
            kind: 'prompt',
          })
          holdNext = true
          const active = session.run({ until: 'turn-end', signal: AbortSignal.timeout(30_000) })
          try {
            await Promise.race([
              started,
              active.then(() => {
                throw new Error('missing active request')
              }),
            ])
            await askSideQuestion(session, 'Ask while running')
            const side = capture.requests.at(-1)
            if (!side) throw new Error('missing active side request')
            expect(sameKey.at(-1)).toBe(true)
            expectExtends(second, side, { throughMessage: 1 })
            expect(side.raw).toContain('Second question')
            expect(side.raw.includes('Unfinished main question')).toBe(false)
          } finally {
            release()
            await expect(active).resolves.toMatchObject({ reason: 'completed' })
          }
          await askSideQuestion(session, 'Group', { contextOnly: true })
          expect(sameKey.at(-1)).toBe(false)
          expect(capture.requests.at(-1)?.raw.includes('First question')).toBe(false)
          await askSideQuestion(session, 'Custom', { label: 'other' })
          expect(sameKey.at(-1)).toBe(false)
          session.preset.model.contextWindow = { primary: 512 }
          await askSideQuestion(session, 'Very small window')
          expect((capture.requests.at(-1)?.body as { tools?: unknown[] } | undefined)?.tools ?? []).toEqual(
            [],
          )
          session.preset.model.contextWindow = {}
          await session.setToolFilter({ deny: ['read'] })
          await askSideQuestion(session, 'Changed permissions')
          expect((capture.requests.at(-1)?.body as { tools?: unknown[] } | undefined)?.tools ?? []).toEqual(
            [],
          )
          expect(sameKey.at(-1)).toBe(false)
        } finally {
          await host.close()
        }
      } finally {
        await capture.close()
        rmSync(dataDir, { recursive: true, force: true })
      }
    },
  )

  it.each(apis)('%s fixture carries a tool call and its result in the next request', async (api) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agnes-wire-tool-'))
    writeFileSync(join(dataDir, 'probe.txt'), 'fixture file body')
    const credentials = writeWireCredential(dataDir)
    let requests = 0
    const capture = await startWireCapture(() => {
      requests++
      return requests === 1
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
            name: 'wire-prefix',
            provider: {
              package: '@agnes/ai',
              routes: [{ route: 'wire', api, baseUrl, credentialRef: 'secret://test/wire', models: [model] }],
            },
            adapters: { secrets: { kind: 'file', path: credentials } },
          },
        },
      })
      try {
        const result = await runOnce(host, { cwd: dataDir, prompt: 'Read probe.txt.' })
        expect(result.reason).toBe('completed')
        expect(result.toolCalls).toContain('read')
        expect(capture.requests).toHaveLength(2)
        const [first, second] = capture.requests
        if (!first || !second) throw new Error('missing loopback request')
        expectExtends(first, second)
        expect(JSON.stringify(second.body)).toContain('fixture file body')
      } finally {
        await host.close()
      }
    } finally {
      await capture.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
