import { newOpState } from '@agnes/core-common/step/op-state'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { AttachmentReceipt, AttachmentScope, AttachmentStore } from '@agnes/extension-api'
import {
  AttachmentError,
  attachmentLink,
  type ContentBlock,
  IncrementalSha256,
  storedAttachment,
} from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { answeredDecision, pendingDecision } from '../../core-ledger/testkit/decision.js'
import { primaryPrefix, summaryRequest } from '../src/execution/turn/compaction-summary.js'
import { visibleAttachmentRefs } from '../src/request/attachment-admission.js'
import { attachmentIndex } from '../src/request/attachment-index.js'
import { attachmentSurface } from '../src/request/attachment-surface.js'
import { renderImage } from '../src/request/image-rendition.js'
import { readSessionAttachment } from '../src/request/session-files.js'
import { readSessionImages } from '../src/request/session-images.js'
import { fakeProvider, textTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession } from './helpers/open-session.js'

function fixture() {
  const objects = new Map<string, Uint8Array>()
  const pending = new Map<string, { scope: AttachmentScope; receipt: AttachmentReceipt }>()
  let ordinal = 0
  const put = async (bytes: Uint8Array, meta?: { mime?: string }) => {
    const ref = {
      sha256: new IncrementalSha256().update(bytes).digest(),
      size: bytes.length,
      mime: meta?.mime ?? 'application/octet-stream',
    }
    objects.set(ref.sha256, bytes.slice())
    return ref
  }
  const attachments: AttachmentStore = {
    async store(scope, bytes, mime, signal) {
      signal.throwIfAborted()
      const receipt = {
        id: `00000000-0000-4000-8000-${String(++ordinal).padStart(12, '0')}`,
        artifact: await put(bytes, { mime }),
      }
      pending.set(receipt.id, { scope, receipt })
      return receipt
    },
    async authorize(scope, receipt) {
      const found = pending.get(receipt.id)
      return (
        !!found &&
        JSON.stringify(found.scope) === JSON.stringify(scope) &&
        JSON.stringify(found.receipt) === JSON.stringify(receipt)
      )
    },
    async confirm(_scope, id) {
      pending.delete(id)
    },
    async discard(_scope, id) {
      pending.delete(id)
    },
    async pendingRoots() {
      return { complete: true, roots: [...pending.values()].map((row) => row.receipt.artifact) }
    },
  }
  const seams = fakeSeams({
    artifacts: {
      put,
      get: async (ref) => {
        const bytes = objects.get(ref.sha256)
        if (!bytes) throw new AttachmentError('ATTACHMENT_MISSING')
        return bytes.slice()
      },
      attachments,
    },
  })
  const provider = fakeProvider([textTurn('saved')])
  provider.models = () => [
    {
      id: 'default',
      route: 'default',
      name: 'Synthetic vision',
      api: 'openai-completions',
      baseUrl: 'https://test.invalid',
      input: ['text', 'image'],
      reasoning: false,
      contextWindow: 10000,
      maxTokens: 1000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      toolCallFormats: ['native'],
      thinkingReplay: 'native',
      contract_id: null,
    },
  ]
  return {
    objects,
    pending,
    seams,
    provider,
    attachments,
    imageInputTokenFallback: ({ imageCount }: { imageCount: number }) => ({ tokens: 128, imageCount }),
  }
}
const inline = (text: string): ContentBlock => ({
  type: 'file',
  name: 'report.txt',
  mimeType: 'text/plain',
  data: btoa(text),
})
const queued = (session: Awaited<ReturnType<typeof openSession>>['session']): ContentBlock[] =>
  (session.latest('inbox') as { items: { content: ContentBlock[] }[] }).items.at(-1)?.content ?? []

describe('artifact-backed input admission', () => {
  it('persists references in inbox and messages, reads exact originals and never exposes raw files in the prompt', async () => {
    const f = fixture()
    const { session, log } = await openSession(f)
    const media: ContentBlock = { type: 'file', name: 'clip.mp4', mimeType: 'video/mp4', data: 'AAECAw==' }
    await session.enqueue('next-turn', { actor, content: [inline('private-original'), media] })
    const content = queued(session)
    expect(content).toHaveLength(2)
    expect(storedAttachment(content[0]!)).toBe(true)
    expect(JSON.stringify(content)).not.toContain(btoa('private-original'))
    expect(f.pending.size).toBe(0)
    await session.acceptInput()
    const [row] = await log.scan({ type: 'user/message', lane: 'main', limit: 1 })
    const original = await readSessionAttachment(
      session,
      { path: `session-file://${row!.seq}/1` },
      new AbortController().signal,
    )
    expect(new TextDecoder().decode(original?.bytes)).toBe('private-original')
    const clip = await readSessionAttachment(
      session,
      { path: `session-file://${row!.seq}/2` },
      new AbortController().signal,
    )
    expect(clip).toMatchObject({
      name: 'clip.mp4',
      mimeType: 'video/mp4',
      bytes: new Uint8Array([0, 1, 2, 3]),
    })
    await expect(
      readSessionAttachment(
        session,
        { path: `session-file://${row!.seq}/1`, maxBytes: 2 },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' })
    expect(
      await readSessionAttachment(
        session,
        { path: `session-file://${session.lastSeq + 1}/1` },
        new AbortController().signal,
      ),
    ).toBeUndefined()
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(JSON.stringify(f.provider.requests)).not.toContain(btoa('private-original'))
    const requests = JSON.stringify(f.provider.requests)
    expect(requests).toContain('session-file://')
    expect(requests).toContain('For shell processing, first use read with save_to')
  })

  it('refuses forged scope/size/MIME/hash and leaves the inbox unchanged on failure', async () => {
    const f = fixture()
    const { session, log } = await openSession(f)
    const receipt = await f.attachments.store(
      { sessionKey: 'foreign', lane: 'main' },
      new Uint8Array([1, 2]),
      'text/plain',
      new AbortController().signal,
    )
    const link = attachmentLink(receipt.artifact, 'foreign', { receiptId: receipt.id })
    await expect(session.enqueue('next-turn', { actor, content: [link] })).rejects.toMatchObject({
      detail: { code: 'ATTACHMENT_NOT_AUTHORIZED' },
    })
    expect(f.pending.has(receipt.id)).toBe(true)
    const own = await f.attachments.store(
      { sessionKey: session.key, lane: session.lane },
      new Uint8Array([3]),
      'text/plain',
      new AbortController().signal,
    )
    for (const artifact of [
      { ...own.artifact, size: 2 },
      { ...own.artifact, mime: 'application/pdf' },
    ])
      await expect(
        session.enqueue('next-turn', {
          actor,
          content: [attachmentLink(artifact, 'forged', { receiptId: own.id })],
        }),
      ).rejects.toMatchObject({ detail: { code: 'ATTACHMENT_NOT_AUTHORIZED' } })
    f.objects.set(own.artifact.sha256, new Uint8Array([9]))
    await expect(
      session.enqueue('next-turn', {
        actor,
        content: [attachmentLink(own.artifact, 'tampered', { receiptId: own.id })],
      }),
    ).rejects.toMatchObject({ detail: { code: 'ATTACHMENT_HASH_MISMATCH' } })
    expect(await log.scan({ type: 'inbox', limit: 10 })).toEqual([])
    const append = vi.spyOn(log, 'append').mockRejectedValueOnce(new Error('synthetic append failure'))
    await expect(session.enqueue('next-turn', { actor, content: [inline('rollback')] })).rejects.toThrow(
      'synthetic append failure',
    )
    append.mockRestore()
    expect([...f.pending.values()].map((entry) => entry.receipt.id).sort()).toEqual(
      [own.id, receipt.id].sort(),
    )
  })

  it('inherits only visible fork prefixes and rejects another lane or a later parent reference', async () => {
    const f = fixture(),
      storage = new MemoryStorage()
    const parent = await openSession({ ...f, storage, key: 'parent' })
    await parent.session.enqueue('next-turn', { actor, content: [inline('prefix')] })
    await parent.session.acceptInput()
    const first = queued(parent.session) // Claimed input is empty; use the immutable message instead.
    expect(first).toEqual([])
    const [message] = await parent.log.scan({ type: 'user/message', limit: 1 })
    const prefix = (message!.data as { content: ContentBlock[] }).content
    await parent.session.run({ until: 'turn-end', signal: new AbortController().signal })
    const cut = parent.session.lastSeq
    await storage.createChild('parent', cut, 'child')
    await parent.session.enqueue('next-turn', { actor, content: [inline('after-boundary')] })
    const late = queued(parent.session)
    const child = await openSession({ ...f, storage, key: 'child', writerRunId: 'child-writer' })
    await expect(child.session.enqueue('next-turn', { actor, content: prefix })).resolves.toBeGreaterThan(cut)
    await expect(child.session.enqueue('next-turn', { actor, content: late })).rejects.toMatchObject({
      detail: { code: 'ATTACHMENT_NOT_AUTHORIZED' },
    })
    await parent.log.close()
    const other = await openSession({
      ...f,
      storage,
      key: 'parent',
      writerRunId: 'lane-writer',
      lane: 'other',
    })
    await expect(other.session.enqueue('next-turn', { actor, content: prefix })).rejects.toMatchObject({
      detail: { code: 'ATTACHMENT_NOT_AUTHORIZED' },
    })
    const read = await readSessionAttachment(
      child.session,
      { path: `session-file://${message!.seq}/1` },
      new AbortController().signal,
    )
    expect(new TextDecoder().decode(read?.bytes)).toBe('prefix')
  })

  it('hydrates only a transient image surface and can copy the image original without a model read', async () => {
    const f = fixture(),
      { session } = await openSession(f)
    const data =
      'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg=='
    await session.enqueue('next-turn', { actor, content: [{ type: 'image', data, mimeType: 'image/png' }] })
    expect(queued(session)[0]).toMatchObject({
      type: 'resource_link',
      attachment: { image: { width: 16, height: 16 } },
    })
    await session.acceptInput()
    const surface = session.surface()
    const { surface: transient } = await attachmentSurface(session, surface)
    expect(JSON.stringify(transient)).toContain(data)
    expect(JSON.stringify(surface)).not.toContain(data)
    const forged = structuredClone(surface)
    const forgedUser = forged.find((node) => node.kind === 'user')!
    const forgedContent = (forgedUser.event.data as { content: ContentBlock[] }).content
    forgedContent[0] = attachmentLink(
      { sha256: 'f'.repeat(64), size: 68, mime: 'image/png' },
      'foreign.png',
      { image: { width: 16, height: 16 } },
    )
    await expect(attachmentSurface(session, forged)).rejects.toMatchObject({
      code: 'ATTACHMENT_NOT_AUTHORIZED',
    })
    const seq = surface.find((node) => node.kind === 'user')!.seq
    const original = await readSessionAttachment(
      session,
      { path: `session-image://${seq}/1` },
      new AbortController().signal,
    )
    expect(Buffer.from(original!.bytes).toString('base64')).toBe(data)
  })
})

it('cancels a provider that ignores its signal without persisting input, and rejects a forged thumbnail', async () => {
  const f = fixture()
  const { session, log } = await openSession(f)
  const receipt = await f.attachments.store(
    { sessionKey: session.key, lane: 'main' },
    new Uint8Array([1]),
    'text/plain',
    new AbortController().signal,
  )
  const thumbnail = { sha256: 'f'.repeat(64), size: 10, mime: 'image/png' }
  const ref = attachmentLink(receipt.artifact, 'original', { receiptId: receipt.id, thumbnail })
  await expect(session.enqueue('next-turn', { actor, content: [ref] })).rejects.toMatchObject({
    detail: { code: 'ATTACHMENT_NOT_AUTHORIZED' },
  })
  f.attachments.store = async () => new Promise(() => {})
  const cancelled = new AbortController()
  const pending = session.enqueue('next-turn', {
    actor,
    content: [inline('cancel me')],
    signal: cancelled.signal,
  })
  cancelled.abort()
  await expect(pending).rejects.toMatchObject({ detail: { code: 'ATTACHMENT_CANCELLED' } })
  expect(await log.scan({ type: 'inbox', limit: 10 })).toEqual([])
})

it('reuses bounded verified attachment metadata across long text history and only scans appended ranges', async () => {
  const f = fixture()
  const { session, log } = await openSession(f)
  await session.enqueue('next-turn', { actor, content: [inline('indexed')] })
  await session.acceptInput()
  for (let page = 0; page < 4; page++)
    await session.append(
      Array.from({ length: 100 }, (_, index) =>
        session.ev('user/message', {
          kind: 'prompt',
          content: [{ type: 'text', text: `text-${page}-${index}` }],
        }),
      ),
    )
  const snapshot = await attachmentIndex(session)
  // A caller cannot mutate the cache's authority through a returned projection snapshot.
  ;(snapshot.refs as Map<string, unknown>).clear()
  const through = session.lastSeq
  const scan = log.scan.bind(log)
  // A storage adapter may enforce an I/O window after indexing. Repeated list/authority reads
  // must work without requesting that historical range (no private-helper or call-count assertion).
  const bounded = vi.spyOn(log, 'scan').mockImplementation((query = {}) => {
    if ((query.fromSeq ?? 0) <= through && query.fromSeq !== query.toSeq)
      throw new Error('historical storage window is closed')
    return scan(query)
  })
  try {
    for (let index = 0; index < 3; index++) {
      expect((await visibleAttachmentRefs(session)).size).toBe(1)
      const list = await readSessionAttachment(
        session,
        { path: 'session-file://list' },
        new AbortController().signal,
      )
      expect(new TextDecoder().decode(list?.bytes)).toContain('report.txt')
      expect(
        await readSessionImages(session, { path: 'session-image://list' }, new AbortController().signal),
      ).toMatchObject({ content: [{ type: 'text', text: 'No images at this offset in this session.' }] })
    }
    await session.enqueue('next-turn', { actor, content: [inline('incremental')] })
    await session.append([session.ev('user/message', { kind: 'prompt', content: queued(session) })])
    expect((await attachmentIndex(session)).files).toHaveLength(snapshot.files.length + 1)
    expect((await visibleAttachmentRefs(session)).size).toBe(2)
  } finally {
    bounded.mockRestore()
  }
})

it('keeps an omitted image prefix across model changes and verified reopen, preserving fresh originals', async () => {
  const f = fixture(),
    storage = new MemoryStorage()
  const baseModels = f.provider.models
  f.provider = fakeProvider(Array.from({ length: 5 }, () => textTurn('saved')))
  f.provider.models = () => baseModels().map((m) => ({ ...m, inputLimits: { images: { maxPerRequest: 4 } } }))
  const { session, log } = await openSession({ ...f, storage, key: 'image-prefix' })
  const data =
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg=='
  for (let turn = 0; turn < 5; turn++) {
    await session.enqueue('next-turn', { actor, content: [{ type: 'image', data, mimeType: 'image/png' }] })
    await session.acceptInput()
    expect(await session.run({ until: 'turn-end', signal: new AbortController().signal })).toMatchObject({
      reason: 'completed',
    })
  }
  const headers = await log.scan({ type: 'request/header', order: 'desc', limit: 1 })
  expect(headers[0]?.data).toMatchObject({ attachmentImagesOmittedThrough: expect.any(Number) })
  await log.close()
  f.provider.models = baseModels
  const reopened = await openSession({ ...f, storage, key: 'image-prefix', writerRunId: 'reopened' })
  const { surface: transient } = await attachmentSurface(reopened.session, reopened.session.surface())
  const images = transient.filter(
    (n) => n.kind === 'user' && JSON.stringify(n.event.data).includes('session-image://'),
  )
  expect(images.length).toBeGreaterThanOrEqual(2)
  expect(JSON.stringify(images.slice(0, 2))).toContain('original not included')
  const [original] = [...f.objects.values()]
  expect(Buffer.from(original!).toString('base64')).toBe(data)
  f.objects.clear()
  const lookup = vi.spyOn(reopened.session.d.runtime, 'artifactGet')
  expect(
    JSON.stringify((await attachmentSurface(reopened.session, reopened.session.surface())).surface),
  ).toContain('original missing')
  expect(lookup).toHaveBeenCalledTimes(1) // All surviving historical references share this digest.
  await reopened.log.close()
})

it('degrades a missing historical original while retaining the current image and refusing corrupt history', async () => {
  const f = fixture()
  const { session } = await openSession(f)
  const historical = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQAAAADsdIMmAAAACHRFWHRtYXJrZXIAME95DiIAAAALSURBVHicY2BABQAAEAABOb2PZQAAAABJRU5ErkJggg==',
    'base64',
  )
  await session.enqueue('next-turn', {
    actor,
    content: [
      { type: 'image', data: historical.toString('base64'), mimeType: 'image/png' },
      {
        type: 'image',
        data: 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg==',
        mimeType: 'image/png',
      },
    ],
  })
  await session.acceptInput()
  await session.run({ until: 'turn-end', signal: new AbortController().signal })
  const oldSha = new IncrementalSha256().update(historical).digest()
  const data =
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg=='
  await session.enqueue('next-turn', { actor, content: [{ type: 'image', data, mimeType: 'image/png' }] })
  await session.acceptInput()
  const previous = f.provider.models
  f.provider.models = () =>
    previous().map((m) => ({ ...m, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' }))
  expect(JSON.stringify((await attachmentSurface(session, session.surface())).surface)).toContain(
    'below this model',
  )
  f.provider.models = previous
  f.objects.delete(oldSha)
  const projected = await attachmentSurface(session, session.surface())
  const oldSeq = session.surface().find((node) => node.kind === 'user')!.seq
  const transient = JSON.stringify(projected.surface)
  expect(transient).toContain('original missing')
  expect(transient).toContain(data)
  expect(await session.run({ until: 'turn-end', signal: new AbortController().signal })).toMatchObject({
    reason: 'completed',
  })
  const shown = f.provider.requests
    .at(-1)
    ?.messages.find((message) =>
      JSON.stringify(message).includes(`session-image://${oldSeq}/1; original missing`),
    )
  expect(JSON.stringify(shown)).toContain(`session-image://${oldSeq}/1; original missing`)
  expect(JSON.stringify(shown)).toContain(`session-image://${oldSeq}/2; pixels`)
  expect(shown?.content.filter((block) => block.type === 'image')).toHaveLength(1)
  f.objects.set(oldSha, new Uint8Array([9]))
  await expect(attachmentSurface(session, session.surface())).rejects.toMatchObject({
    code: 'ATTACHMENT_HASH_MISMATCH',
  })
})

const validImage = {
  type: 'image' as const,
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg==',
}

it.each(['split', 'steer', 'resume', 'compacted', 'compacted-present'] as const)(
  'refuses a lost image before inference in a %s turn',
  async (mode) => {
    const f = fixture()
    const { session, log } = await openSession(f)
    await session.enqueue('next-turn', {
      actor,
      deliveredBy: { kind: 'bundled-app', appId: 'test' },
      content: [
        { type: 'text', text: 'inspect' },
        {
          type: 'text',
          text: 'reference',
          reference: { source: 'session', id: 's', label: 's', hash: 'a'.repeat(64), truncated: false },
        },
        ...(mode === 'steer' ? [] : [validImage]),
      ],
    })
    await session.acceptInput()
    if (mode === 'steer') {
      await session.enqueue('next-step', { actor, kind: 'steer', content: [validImage] })
      await session.controls.claim()
    }
    if (mode === 'resume') {
      const original = session.op()!
      await session.endTurn('completed')
      const asked = pendingDecision('r1', { owner: 'core/gate', lane: session.lane })
      await log.append(
        [asked, answeredDecision(asked, log.lastSeq + 2)].map((data) =>
          session.ev('decision/state', data, { register: 'decision/state' }),
        ),
      )
      const seq = log.lastSeq + 1
      await session.transition(
        [
          session.ev('turn/start', {
            turn: 2,
            trigger: 'approval-resume',
            continues: { turn: 1, step: 0, toolUseId: '', requestId: 'r1' },
          }),
        ],
        newOpState({ ...original.meta, turn: 2, triggerSeq: seq }, seq),
      )
      await session.rehydrateTurn(session.op()!)
    }
    if (mode.startsWith('compacted')) {
      const rows = session.surface()
      const last = rows.at(-1)!
      if (mode === 'compacted-present') {
        await log.append([
          session.ev('assistant/message', {
            content: [{ type: 'text', text: 'retained suffix' }],
            stopReason: 'end_turn',
          }),
        ])
      }
      await log.append([
        session.ev(
          'assistant/message',
          { content: [{ type: 'text', text: 'summary' }], stopReason: 'end_turn' },
          {
            surfaceOp: { op: 'replace', start: rows[0]!.seq, end: last.seq },
            sourceEventSeqs: rows.map((r) => r.seq),
          },
        ),
      ])
      expect(JSON.stringify(session.surface())).not.toContain('attachment":')
      const prepared = await attachmentSurface(session, session.surface())
      expect(JSON.stringify(prepared.surface)).toContain(validImage.data)
      if (mode === 'compacted-present') {
        await session.run({ until: 'turn-end', signal: session.ac.signal })
        expect(
          f.provider.requests.some((r) =>
            r.messages.some((m) => m.content.some((b) => b.type === 'image' && b.data === validImage.data)),
          ),
        ).toBe(true)
        const sent = JSON.stringify(f.provider.requests.at(-1)?.messages)
        expect(sent).toContain('retained suffix')
        expect(sent.indexOf('summary')).toBeLessThan(sent.indexOf('retained suffix'))
        await log.close()
        return
      }
    }
    f.objects.clear()
    await expect(attachmentSurface(session, session.surface())).rejects.toMatchObject({
      code: 'ATTACHMENT_MISSING',
    })
    const outcome = await session
      .run({ until: 'turn-end', signal: new AbortController().signal })
      .catch((error) => error)
    expect(outcome).not.toMatchObject({ reason: 'completed' })
    expect(f.provider.calls).toBe(0)
    await log.close()
  },
)

it.each([
  'ATTACHMENT_NOT_AUTHORIZED',
  'ATTACHMENT_HASH_MISMATCH',
  'ATTACHMENT_UNAVAILABLE',
  'ATTACHMENT_DATA',
] as const)('keeps %s fatal before the provider is called', async (code) => {
  const f = fixture()
  const { session } = await openSession(f)
  await session.enqueue('next-turn', { actor, content: [validImage] })
  await session.acceptInput()
  if (code === 'ATTACHMENT_HASH_MISMATCH') {
    for (const key of f.objects.keys()) f.objects.set(key, Uint8Array.of(0))
  } else if (code === 'ATTACHMENT_DATA') {
    f.attachments.imageVersion = async (scope, _original, _policy, signal) => ({
      ...(await f.attachments.store(scope, Uint8Array.of(42), 'image/png', signal)),
      width: 16,
      height: 16,
    })
  } else {
    vi.spyOn(session.d.runtime, 'artifactGet').mockRejectedValue(
      code === 'ATTACHMENT_UNAVAILABLE' ? new Error('disk busy') : new AttachmentError(code),
    )
  }
  await expect(attachmentSurface(session, session.surface())).rejects.toMatchObject({ code })
  await session.run({ until: 'turn-end', signal: new AbortController().signal }).catch(() => undefined)
  expect(f.provider.calls).toBe(0)
})
it('scales verified inline originals before checking model delivery dimensions', async () => {
  const f = fixture()
  // A 1500 × 1500 one-bit PNG exceeds the delivery pixel budget before scaling.
  const original = {
    ...validImage,
    data:
      'iVBORw0KGgoAAAANSUhEUgAABdwAAAXcAQAAAAAQTnHJAAABKUlEQVR42u3BAQ0AAADCoPdPbQ8HFAAAAAAAAAAAAAAAAAA' +
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB8GlOoAAEt3GInAAAAAElFTkSuQmCC',
  }
  const records = f.provider.models()
  f.provider.models = () =>
    records.map((m) => ({
      ...m,
      inputLimits: { images: { maxPerMessage: 1, resize: { maxWidth: 8, maxHeight: 8 } } },
    }))
  f.attachments.imageVersion = async (scope, _original, _policy, signal) => ({
    ...(await f.attachments.store(
      scope,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQAAAADsdIMmAAAACHRFWHRtYXJrZXIAME95DiIAAAALSURBVHicY2BABQAAEAABOb2PZQAAAABJRU5ErkJggg==',
        'base64',
      ),
      'image/png',
      signal,
    )),
    width: 8,
    height: 8,
  })
  const { session } = await openSession(f)
  await expect(session.enqueue('next-turn', { actor, content: [validImage, validImage] })).rejects.toThrow(
    /at most 1/,
  )
  await session.enqueue('next-turn', { actor, content: [original] })
  await session.acceptInput()
  expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'completed',
  )
  expect(JSON.stringify(f.provider.requests)).toContain(
    'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQAAAADsdIMmAAAACHRFWHRtYXJrZXIAME95DiIAAAALSURBVHicY2BABQAAEAABOb2PZQAAAABJRU5ErkJggg==',
  )
  installReloadRuntime(session, f)
  const user = session.surface().find((n) => n.kind === 'user')!
  const path = `session-image://${user.seq}/1`
  const reloaded = await readSessionImages(session, { path }, session.ac.signal)
  expect(reloaded.content).toContainEqual(
    expect.objectContaining({ type: 'image', ref: expect.objectContaining({ mime: 'image/png' }) }),
  )
  const emitted = reloaded.content.find((b) => b.type === 'image')
  if (emitted?.type !== 'image') throw Error('missing rendition')
  await session.append([session.ev('user/message', user.event.data)])
  const duplicate = session.surface().at(-1)!
  session.d.requestMedia = {
    ...session.d.requestMedia!,
    mediaLimits: {
      ...session.d.requestMedia!.mediaLimits,
      maxSelectedPixels: 64,
      maxSelectedBytes: emitted.ref.size,
    },
  }
  f.provider.models = () => records
  const rendition = vi.spyOn(f.attachments, 'imageVersion')
  const both = await readSessionImages(
    session,
    { path: `${path},${duplicate.seq}/1`, max_edge: 8 },
    session.ac.signal,
  )
  expect(rendition.mock.calls.at(-1)?.[2]).toMatchObject({ maxWidth: 8, maxHeight: 8 })
  expect((await readSessionImages(session, { path, max_edge: 7 }, session.ac.signal)).isError).toBe(true)
  expect(both.isError).not.toBe(true)
  expect(both.content.filter((b) => b.type === 'image')).toHaveLength(1)
  const read = vi.spyOn(session.d.runtime, 'artifactGet')
  expect(
    (await readSessionImages(session, { path: `${path},${user.seq}/2` }, session.ac.signal)).isError,
  ).toBe(true)
  expect(read).not.toHaveBeenCalled()
  expect(JSON.stringify(f.provider.requests)).not.toContain(original.data)
  const input = { bytes: Buffer.from(original.data, 'base64'), mimeType: original.mimeType }
  const policy = { maxWidth: 2048, maxHeight: 2048, maxPixels: 2048 ** 2, maxBytes: 4096, jpegQuality: 85 }
  f.attachments.imageVersion = async (_scope, artifact) => ({
    id: 'copy',
    artifact,
    width: 1500,
    height: 1500,
  })
  await expect(renderImage(session, input, policy, session.ac.signal)).resolves.toMatchObject({
    width: 1500,
    height: 1500,
  })
  await expect(
    renderImage(session, input, { ...policy, maxPixels: 1456 ** 2 }, session.ac.signal),
  ).rejects.toMatchObject({ code: 'ATTACHMENT_DATA' })
  f.attachments.imageVersion = async (_scope, artifact) => ({ id: 'copy', artifact, width: 16, height: 16 })
  await expect(renderImage(session, input, policy, session.ac.signal)).rejects.toMatchObject({
    code: 'ATTACHMENT_DATA',
  })
})

it('honours a replacement history and its target even while the ledger owns a required image', async () => {
  const f = fixture()
  const { session, log } = await openSession(f)
  await session.enqueue('next-turn', { actor, content: [validImage] })
  await session.acceptInput()
  const read = vi.spyOn(session.d.runtime, 'artifactGet')
  const model = f.provider.models()[0]!
  expect((await attachmentSurface(session, [], { model, history: 'explicit' })).surface).toEqual([])
  expect(read).not.toHaveBeenCalled()
  await expect(
    attachmentSurface(session, session.surface(), {
      model: { ...model, input: ['text'] },
      history: 'ledger',
    }),
  ).rejects.toMatchObject({ code: 'ATTACHMENT_COUNT' })
  expect(read).not.toHaveBeenCalled()
  await log.close()
})
it('rejects swapped receipts and over-cap visual counts before publishing the inbox', async () => {
  const f = fixture()
  const { session, log } = await openSession(f)
  const storing = f.attachments.store.bind(f.attachments)
  const spy = vi.spyOn(f.attachments, 'store').mockImplementation((scope, bytes, mime, signal) => {
    const other = bytes.slice()
    other[other.length - 1] = other[other.length - 1]! ^ 1
    return storing(scope, other, mime, signal)
  })
  await expect(session.enqueue('next-turn', { actor, content: Array(9).fill(validImage) })).rejects.toThrow()
  expect(spy).not.toHaveBeenCalled()
  await expect(session.enqueue('next-turn', { actor, content: [validImage] })).rejects.toThrow()
  expect(f.pending.size).toBe(0)
  expect(f.provider.calls).toBe(0)
  await log.close()
})

it('cancels a pending rendition upload and discards its late receipt', async () => {
  const f = fixture(),
    { session } = await openSession(f)
  let start!: () => void, release!: () => void
  const started = new Promise<void>((r) => {
      start = r
    }),
    gate = new Promise<void>((r) => {
      release = r
    })
  const put = f.attachments.store.bind(f.attachments)
  f.attachments.store = async (scope, bytes, mime) => {
    start()
    await gate
    return put(scope, bytes, mime, new AbortController().signal)
  }
  f.attachments.imageVersion = async () => {
    throw Error('cancelled rendition must not run')
  }
  const aborted = new AbortController(),
    discard = vi.spyOn(f.attachments, 'discard')
  const work = renderImage(
    session,
    { bytes: Buffer.from(validImage.data, 'base64'), mimeType: 'image/png' },
    { maxBytes: 4096, maxWidth: 16, maxHeight: 16, jpegQuality: 85 },
    aborted.signal,
  )
  await started
  aborted.abort()
  await expect(work).rejects.toThrow()
  release()
  await vi.waitFor(() => expect(discard).toHaveBeenCalledTimes(1))
  expect(f.pending.size).toBe(0)
})

it('converts only the selected legacy photo into a pixel-only summary on the final wire', async () => {
  const f = fixture(),
    { session, log } = await openSession(f)
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'summarize' }] })
  await session.acceptInput()
  const marked = {
    ...validImage,
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQAAAADsdIMmAAAACHRFWHRtYXJrZXIAME95DiIAAAALSURBVHicY2BABQAAEAABOb2PZQAAAABJRU5ErkJggg==',
  }
  await log.append([session.ev('user/message', { content: [marked] })])
  const node = session.surface().at(-1)!
  const { wire } = await summaryRequest(
    session,
    {
      keepFromSeq: node.seq + 1,
      summarizeRange: [node.seq, node.seq],
      prompts: { system: 'summarize', history: 'history' },
      details: { readFiles: [], modifiedFiles: [] },
      maxTokens: 64,
    },
    { nodes: [node], instruction: 'summary', wide: false, quote: { node, text: 'photo' } },
    [],
    { route: 'default', model: 'default' },
    await primaryPrefix(session),
  )
  const photos = wire.messages.flatMap((m) => m.content.flatMap((b) => (b.type === 'image' ? [b] : [])))
  expect(photos).toHaveLength(1)
  expect(Buffer.from(photos[0]!.data, 'base64').includes(Buffer.from('marker'))).toBe(false)
  expect(JSON.stringify(wire)).not.toContain(marked.data)
})

it('stops an over-quota cold attachment scan on its first page', async () => {
  const f = fixture(),
    { session, log } = await openSession(f)
  await log.append(Array.from({ length: 210 }, () => session.ev('user/message', { content: [validImage] })))
  const scan = vi.spyOn(log, 'scan')
  await expect(attachmentIndex(session, 2)).rejects.toThrow('ATTACHMENT_QUOTA')
  expect(scan.mock.calls).toHaveLength(1)
})

it('persists the final wire-byte history cut across reopen and a larger model limit', async () => {
  const f = fixture(),
    storage = new MemoryStorage(),
    base = f.provider.models()[0]!
  let maxRequestBytes = 50000
  f.provider.models = () => [{ ...base, inputLimits: { maxRequestBytes } }]
  const { session, log } = await openSession({ ...f, storage, key: 'wire-cut' })
  const turn = async (content: ContentBlock[]) => {
    await session.enqueue('next-turn', { actor, content })
    await session.acceptInput()
    expect((await session.run({ until: 'turn-end', signal: session.ac.signal })).reason).toBe('completed')
  }
  await turn([validImage])
  const seq = session.surface().find((n) => n.kind === 'user')!.seq
  maxRequestBytes = 350
  await turn([{ type: 'text', text: 'continue' }])
  expect(
    f.provider.requests.at(-1)?.messages.flatMap((m) => m.content.filter((b) => b.type === 'image')),
  ).toEqual([])
  expect((await log.scan({ type: 'request/header', limit: 1, order: 'desc' }))[0]?.data).toMatchObject({
    attachmentImagesOmittedThrough: seq,
  })
  await log.close()
  maxRequestBytes = 50000
  const reopened = await openSession({ ...f, storage, key: 'wire-cut', writerRunId: 'reopened' })
  expect(
    JSON.stringify((await attachmentSurface(reopened.session, reopened.session.surface())).surface),
  ).toContain('original not included')
  await reopened.log.close()
})
it.each(['inline', 'receipt', 'without-store'] as const)(
  'checks required Base64 against request capacity before intake for %s',
  async (mode) => {
    const f = fixture(),
      model = f.provider.models()[0]!
    const maxRequestBytes = 180
    f.provider.models = () => [{ ...model, inputLimits: { maxRequestBytes } }]
    const { session } = await openSession(mode === 'without-store' ? { ...f, seams: fakeSeams() } : f)
    const submit = async (image: typeof validImage) => {
      const receipt =
        mode === 'receipt'
          ? await f.attachments.store(
              { sessionKey: session.key, lane: session.lane },
              Buffer.from(image.data, 'base64'),
              'image/png',
              session.ac.signal,
            )
          : undefined
      const content = receipt
        ? attachmentLink(receipt.artifact, 'pic.png', {
            receiptId: receipt.id,
            image: { width: 16, height: 16 },
          })
        : image
      return session.enqueue('next-turn', { actor, content: [content] })
    }
    const textured = {
      ...validImage,
      data: 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAABDklEQVR4nGNgEFQydglNK++YuWr3mbvv/jPwyuk7BCYVt0xdtv3EzVe/eRiktG184/IbJi7afOTqs+8ckgzqFp5R2TW989YfuPjoM4uoGoOJa1h6Rees1XvO3nsPMo/BMSi5pHXa8h0nb73+AzKPwS++oHHS4i1Hrz3/wQkyjyE6p7Zv/oaDlx5/YRUDmceQUdk1e83ec/c/MAopg8xjKG2bvmLnqdtv/vLJG4DMY2iavGTrsesvfnJJ69iCzGPoX7Dx0OUnX9nENSy9QOYxzFm77/yDj0zCKqZu4SDzGFbuOn3n7T9+BUOn4BSQeQzbjt94+YtbRtfOP6EQZB7D4StPv7FLaFp5x+TWgcwDABFufgH6uZn8AAAAAElFTkSuQmCC',
    }
    await expect(submit(textured)).rejects.toMatchObject({ detail: { code: 'ATTACHMENT_BYTES' } })
    expect((session.latest('inbox') as { items?: unknown[] } | undefined)?.items ?? []).toEqual([])
    await submit(validImage)
    expect(queued(session)).toHaveLength(1)
  },
)

function installReloadRuntime(
  session: Awaited<ReturnType<typeof openSession>>['session'],
  f: ReturnType<typeof fixture>,
) {
  session.d.requestMedia = {
    readArtifact: ({ sha256 }) => f.objects.get(sha256),
    surfaceLimits: {
      maxLedgerEvents: 64,
      maxSurfaceNodes: 32,
      maxContentBlocks: 32,
      maxManifestEntries: 8,
      maxCandidateBytes: 4096,
      maxCandidatePixels: 65_536,
    },
    mediaLimits: {
      maxManifestEntries: 8,
      maxSelectedImages: 1,
      maxSelectedBlocks: 2,
      maxBytesPerImage: 4096,
      maxDimensionPerImage: 1456,
      maxPixelsPerImage: 65_536,
      maxSelectedBytes: 4096,
      maxSelectedPixels: 65_536,
    },
  }
}

it.each(['read', 'publish'] as const)(
  'cancels an explicit reload while its %s port is stalled',
  async (mode) => {
    const f = fixture(),
      { session } = await openSession(f)
    await session.enqueue('next-turn', { actor, content: [validImage] })
    await session.acceptInput()
    installReloadRuntime(session, f)
    const seq = session.surface().find((n) => n.kind === 'user')!.seq
    let resume!: () => void, started!: () => void
    const pending = new Promise<void>((r) => {
        resume = r
      }),
      invoked = new Promise<void>((r) => {
        started = r
      })
    if (mode === 'read') {
      const read = session.d.runtime.artifactGet.bind(session.d.runtime)
      vi.spyOn(session.d.runtime, 'artifactGet').mockImplementationOnce(async (ref) => {
        started()
        await pending
        return read(ref)
      })
    } else {
      const put = session.d.runtime.artifactPut.bind(session.d.runtime)
      vi.spyOn(session.d.runtime, 'artifactPut').mockImplementationOnce(async (...args) => {
        started()
        await pending
        return put(...args)
      })
    }
    const ac = new AbortController()
    const result = readSessionImages(session, { path: `session-image://${seq}/1` }, ac.signal)
    await invoked
    ac.abort()
    try {
      await expect(result).rejects.toThrow(/cancel/i)
    } finally {
      resume()
    }
  },
)
it('deduplicates identical verified legacy sources before charging a one-image reload limit', async () => {
  const f = fixture(),
    { session } = await openSession(f)
  await session.append([
    session.ev('user/message', {
      content: [
        validImage,
        validImage,
        {
          ...validImage,
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQAAAADsdIMmAAAACHRFWHRtYXJrZXIAME95DiIAAAALSURBVHicY2BABQAAEAABOb2PZQAAAABJRU5ErkJggg==',
        },
      ],
    }),
  ])
  installReloadRuntime(session, f)
  const seq = session.surface().find((n) => n.kind === 'user')!.seq
  const read = (i: number) =>
    readSessionImages(session, { path: `session-image://${seq}/1,${seq}/${i}` }, session.ac.signal)
  expect((await read(2)).content.filter((b) => b.type === 'image')).toHaveLength(1)
  expect(await read(3)).toMatchObject({
    isError: true,
    content: [{ type: 'text', text: expect.stringMatching(/up to 1/) }],
  })
})
it('omits optional legacy tool and user pixels without hydration at zero delivery bytes, and refuses a required photo', async () => {
  const f = fixture(),
    { session } = await openSession(f),
    model = { ...f.provider.models()[0]!, inputLimits: { images: { resize: { maxBytes: 3 } } } }
  await session.append([session.ev('user/message', { content: [validImage] })])
  const user = session.surface()[0]!
  const tool = {
    ...user,
    kind: 'tool_result' as const,
    seq: user.seq + 1,
    event: { ...user.event, origin: 'tool:read' as const, data: { toolUseId: 'x', content: [validImage] } },
  }
  const historical = await attachmentSurface(session, [user, tool], { model, history: 'ledger' })
  expect(JSON.stringify(historical.surface)).not.toContain(validImage.data)
  expect(JSON.stringify(historical.surface)).toContain('original not included')
  await expect(
    attachmentSurface(
      session,
      session.surface().filter((n) => n.kind === 'user'),
      { model, history: 'explicit' },
    ),
  ).rejects.toMatchObject({ code: 'ATTACHMENT_BYTES' })
})
