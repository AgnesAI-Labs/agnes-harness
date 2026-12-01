import type { RuntimeBuildInfo } from '@agnes/protocol/gen/app-server'
import { afterEach, expect, it, vi } from 'vitest'
import { githubMainSha } from './github-read.js'
import { createVersionQuery } from './version-query.js'

const R = 'a'.repeat(40),
  T = 'b'.repeat(40),
  U = 'c'.repeat(40)
const TYPE = 'application/x-git-upload-pack-advertisement'
const build: RuntimeBuildInfo = {
  schemaVersion: 1,
  version: '0.1.0',
  buildId: 'fixture',
  builtAt: '2026-12-01T00:00:00Z',
  commit: R,
  distribution: 'source',
}
const packet = (text: string) => (Buffer.byteLength(text) + 4).toString(16).padStart(4, '0') + text
const advertisement = (target = T) =>
  packet('# service=git-upload-pack\n') +
  '0000' +
  packet(`${R} HEAD\0multi_ack symref=HEAD:refs/heads/develop\n`) +
  packet(`${U} refs/heads/main-old\n`) +
  packet(`${target} refs/heads/main\n`) +
  packet(`${R} refs/tags/main\n`) +
  '0000'
const response = (body = advertisement()) => new Response(body, { headers: { 'content-type': TYPE } })
afterEach(() => vi.useRealTimers())

it('reads immutable runtime facts locally, coalesces concurrent checks and queries again after completion', async () => {
  let target = T
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe(
      'https://github.com/AgnesAI-Labs/agnes-harness.git/info/refs?service=git-upload-pack',
    )
    expect(init).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store' })
    const headers = new Headers(init?.headers)
    expect(headers.has('authorization')).toBe(false)
    expect(headers.has('cookie')).toBe(false)
    expect(headers.has('if-none-match')).toBe(false)
    return response(advertisement(target))
  })
  const input = { ...build }
  const query = createVersionQuery(input, { fetcher })
  input.commit = U
  expect(query.get().build.commit).toBe(R)
  expect(fetcher).not.toHaveBeenCalled()
  const [first, concurrent] = await Promise.all([query.check(), query.check()])
  expect(first).toMatchObject({ runningSha: R, targetSha: T, status: 'different' })
  expect(concurrent).toEqual(first)
  target = U
  const next = await query.check()
  expect(next).toMatchObject({ targetSha: U, status: 'different' })
  expect(next.checkId).not.toBe(first.checkId)
  first.targetSha = R
  expect(concurrent.targetSha).toBe(T)
  const snapshot = query.get()
  snapshot.lastCheck!.targetSha = R
  expect(query.get().lastCheck?.targetSha).toBe(U)
  expect(query.get().canInstall).toBe(false)
})

it.each([T, null])('distinguishes identical and unknown runtime identities (%s)', async (commit) => {
  const query = createVersionQuery({ ...build, commit }, { fetcher: async () => response() })
  expect((await query.check()).status).toBe(commit ? 'same' : 'unknown')
})

it('retains a successful observation on failure and allows an immediate manual retry', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => response())
  const query = createVersionQuery(build, { fetcher })
  const before = await query.check()
  fetcher.mockResolvedValueOnce(
    new Response('private error', { status: 429, headers: { 'retry-after': '3600' } }),
  )
  await expect(query.check()).rejects.toMatchObject({
    code: 'github-rate-limit',
    message: 'github-rate-limit',
  })
  expect(query.get()).toMatchObject({ lastCheck: before, lastError: 'github-rate-limit' })
  await expect(query.check()).resolves.toMatchObject({ targetSha: T })
  expect(query.get().lastError).toBeNull()
})

it.each([
  ['HTML instead of Git', '<html>login</html>'],
  ['nonhex length', 'zzzz'],
  ['short header', '001'],
  ['short packet', '0003'],
  ['truncated data', '00ff# service=git-upload-pack\n'],
  ['wrong service', advertisement().replace('git-upload-pack', 'git-receive-pk')],
  ['missing service flush', advertisement().replace('0000', '0004')],
  ['missing final flush', advertisement().slice(0, -4)],
  ['trailing data', advertisement() + 'junk'],
  ['missing main', advertisement().replace('refs/heads/main\n', 'refs/heads/other\n')],
  ['invalid SHA', advertisement().replace(T, 'z'.repeat(40))],
  ['zero SHA', advertisement('0'.repeat(40))],
  ['ambiguous main', advertisement().slice(0, -4) + packet(`${R} refs/heads/main\n`) + '0000'],
  ['remote error', packet('# service=git-upload-pack\n') + '0000' + packet('ERR private failure\n') + '0000'],
  ['v2 without refs', packet('# service=git-upload-pack\n') + '0000' + packet('version 2\n') + '0000'],
])('refuses malformed advertisements: %s', async (_name, body) => {
  await expect(githubMainSha(async () => response(body))).rejects.toMatchObject({
    code: 'github-invalid-response',
  })
})

it('parses pkt lengths as bytes even when transport chunks split headers and UTF-8 reference names', async () => {
  const body = advertisement().slice(0, -4) + packet(`${U} refs/heads/示例\n`) + '0000'
  const bytes = Buffer.from(body)
  let offset = 0
  const stream = new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) controller.close()
      else controller.enqueue(bytes.subarray(offset, ++offset))
    },
  })
  await expect(
    githubMainSha(async () => new Response(stream, { headers: { 'content-type': TYPE } })),
  ).resolves.toBe(T)
})

it.each([
  [200, { 'content-type': 'text/html' }, 'github-invalid-response'],
  [204, {}, 'github-unavailable'],
  [302, { location: 'https://evil.example' }, 'github-unavailable'],
  [401, {}, 'github-unavailable'],
  [403, {}, 'github-unavailable'],
  [403, { 'retry-after': '60' }, 'github-rate-limit'],
  [429, {}, 'github-rate-limit'],
  [503, {}, 'github-unavailable'],
] as const)('classifies HTTP %s without exposing response bodies', async (status, headers, code) => {
  await expect(
    githubMainSha(async () => new Response(status === 204 ? null : 'private details', { status, headers })),
  ).rejects.toMatchObject({ code, message: code })
})

it('bounds responses and cancels reading when the size limit is exceeded', async () => {
  const cancel = vi.fn()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(1_048_577))
    },
    cancel,
  })
  await expect(
    githubMainSha(async () => new Response(stream, { headers: { 'content-type': TYPE } })),
  ).rejects.toMatchObject({ code: 'github-response-too-large' })
  expect(cancel).toHaveBeenCalled()
})

it.each(['headers', 'body'] as const)(
  'enforces the 15 second total deadline while waiting for %s',
  async (phase) => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const cancel = vi.fn()
    const fetcher: typeof fetch = async (_url, init) => {
      signal = init?.signal ?? undefined
      if (phase === 'headers') return new Promise(() => {})
      return new Response(new ReadableStream({ cancel }), { headers: { 'content-type': TYPE } })
    }
    const query = createVersionQuery(build, { fetcher })
    const rejected = expect(query.check()).rejects.toMatchObject({ code: 'github-timeout' })
    await vi.advanceTimersByTimeAsync(15_000)
    await rejected
    expect(signal?.aborted).toBe(true)
    if (phase === 'body') expect(cancel).toHaveBeenCalled()
    expect(query.get()).toMatchObject({ lastCheck: null, lastError: 'github-timeout' })
  },
)

it('cleans up a response that arrives after its request deadline', async () => {
  vi.useFakeTimers()
  let deliver!: (response: Response) => void
  const rejected = expect(
    githubMainSha(
      () =>
        new Promise((resolve) => {
          deliver = resolve
        }),
    ),
  ).rejects.toMatchObject({ code: 'github-timeout' })
  await vi.advanceTimersByTimeAsync(15_000)
  await rejected
  const cancel = vi.fn()
  deliver(new Response(new ReadableStream({ cancel }), { headers: { 'content-type': TYPE } }))
  await vi.advanceTimersByTimeAsync(0)
  expect(cancel).toHaveBeenCalled()
})
