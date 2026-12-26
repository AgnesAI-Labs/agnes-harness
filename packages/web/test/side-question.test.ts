/** @vitest-environment happy-dom */

import { expect, it, vi } from 'vitest'
import { createSideQuestions, parseSideQuestion } from '../src/app/side-question.js'
import { type ComposerDraftReferences, ComposerDrafts } from '../src/composer-drafts.js'

const emptyReferences: ComposerDraftReferences = { files: [], skills: [] }

function fixture() {
  const session = { id: 'one' }
  const pending = Promise.resolve({ text: 'stale', model: 'test' })
  const store = new Map<string, string>()
  const drafts = new ComposerDrafts(
    {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        store.set(key, value)
      },
    },
    'side-test',
  )
  const btw = vi.fn((_id: string, _question: string, _options: { signal: AbortSignal }) => pending)
  let draft = '/btw text'
  let references = emptyReferences
  const context = {
    client: { session: { btw } },
    current: session,
    connected: true,
    composerRuntime: {
      getDraft: () => draft,
      setDraft: (s: string) => {
        draft = s
      },
      getAttachmentBlocks: () => [],
      getDraftReferences: () => references,
      restoreDraftReferences: (next: ComposerDraftReferences) => {
        references = next
      },
      hasPendingImages: () => false,
    },
    references: { getSnapshot: () => [] as string[] },
    t: (k: string) => k,
  }
  const side = createSideQuestions(
    context as unknown as Parameters<typeof createSideQuestions>[0],
    vi.fn(),
    () => {
      const main = drafts.readWithReferences()
      context.composerRuntime.setDraft(main.text)
      context.composerRuntime.restoreDraftReferences(main.references)
    },
  )
  return { side, context, btw, pending, drafts, composer: context.composerRuntime }
}

it.each([
  { main: '', edits: ['/btw text'] },
  { main: '', edits: ['/', '/b', '/bt', '/btw', '/btw ', '/btw text'] },
  { main: 'Recovered @report.md $review', edits: ['/btw text'] },
  { main: 'Recovered @report.md $review', edits: ['/', '/b', '/bt', '/btw', '/btw text'] },
])('returns to the main draft after sending a private question (%#)', ({ main, edits }) => {
  const { side, drafts, composer, btw } = fixture()
  const references = main
    ? {
        files: [{ name: 'report.md', path: '/project/report.md', directory: false }],
        skills: [{ name: 'review' }],
      }
    : emptyReferences
  composer.setDraft(main)
  composer.restoreDraftReferences(references)
  drafts.save({ text: main, references })
  for (const text of edits) {
    composer.setDraft(text)
    composer.restoreDraftReferences(emptyReferences)
    drafts.save({ text, references: composer.getDraftReferences() })
  }
  expect(side.submit()).toBe(true)
  expect(composer.getDraft()).toBe(main)
  expect(composer.getDraftReferences()).toEqual(references)
  expect(drafts.readWithReferences()).toEqual({ text: main, references })
  expect(btw).toHaveBeenCalledWith('one', 'text', { signal: expect.any(AbortSignal) })
})

it('keeps ordinary slash drafts through edits and switching conversations', () => {
  const { drafts } = fixture()
  drafts.select('fixture', 'a', '')
  const originalKey = drafts.key
  const edit = (text: string) => drafts.save({ text, references: emptyReferences })
  for (const text of ['original', '/', '/b', '/bt']) edit(text)
  expect(drafts.read()).toBe('/bt')
  expect(drafts.select('fixture', 'b', '/bt')).toBe('')
  for (const text of ['/', '/b', '/bt']) edit(text)
  const recovered = '/bt\nRecovered message in A'
  drafts.save({ text: recovered, references: emptyReferences }, originalKey)
  edit('/btw')
  expect(drafts.read()).toBe('')
  edit('/btwx')
  expect(drafts.read()).toBe('/btwx')
  const next = '/btw private detail'
  edit(next)
  expect(drafts.select('fixture', 'a', next)).toBe(recovered)
  expect(drafts.select('fixture', 'b', recovered)).toBe('/btwx')
})

it('takes the whole slash word only and never turns an invalid side question into a prompt', () => {
  expect(parseSideQuestion('  /btw\nline 1\nline 2  ')).toBe('line 1\nline 2')
  for (const line of ['/btwx hi', 'ask /btw', '/btw.other']) expect(parseSideQuestion(line)).toBeUndefined()
  const { side, context, btw, composer } = fixture()
  for (const [draft, key] of [
    ['/btw  ', 'empty'],
    ['/btw ' + '字'.repeat(4001), 'tooLong'],
  ] as const) {
    composer.setDraft(draft)
    expect(side.submit()).toBe(true)
    expect(side.read()?.error).toBe('composer.side.' + key)
    expect(composer.getDraft()).toBe(draft)
  }
  context.references.getSnapshot = () => ['ref']
  composer.setDraft('/btw ask')
  expect(side.submit()).toBe(true)
  expect(side.read()?.error).toBe('composer.side.attachments')
  composer.setDraft('ordinary')
  expect(side.submit()).toBe(false)
  expect(btw).not.toHaveBeenCalled()
})

it.each(['close', 'replace', 'disconnect'])(
  'discards a late side answer on %s and preserves later typing',
  async (reason) => {
    const { side, context, btw, pending, composer } = fixture()
    expect(side.submit()).toBe(true)
    expect(side.read()?.busy).toBe(true)
    expect(composer.getDraft()).toBe('')
    composer.setDraft('/btw later')
    expect(side.submit()).toBe(true)
    expect(btw).toHaveBeenCalledTimes(1)
    const signal = btw.mock.calls[0]?.[2].signal
    if (reason === 'close') side.close()
    if (reason === 'replace') context.current = { id: 'one' }
    if (reason === 'disconnect') context.connected = false
    expect(side.read()).toBeUndefined()
    expect(signal?.aborted).toBe(true)
    await pending
    expect(side.read()).toBeUndefined()
    expect(composer.getDraft()).toBe('/btw later')
  },
)

it('does not expose server errors or fall back to a main turn on unsupported methods', async () => {
  const { side, btw } = fixture()
  btw.mockRejectedValueOnce({ code: -32601, message: 'private transport error' })
  expect(side.submit()).toBe(true)
  await vi.waitFor(() => expect(side.read()?.error).toBe('composer.side.unsupported'))
})

it('does not carry, save or restore a private draft across sessions', () => {
  const store = new Map<string, string>()
  const drafts = new ComposerDrafts(
    {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, s) => {
        store.set(k, s)
      },
    },
    'test',
  )
  drafts.select('p', 'a', '')
  expect(drafts.select('p', 'b', '/btw private', { carry: true })).toBe('')
  expect(drafts.select('p', 'a', 'ordinary')).toBe('')
  expect(drafts.select('p', 'b', ' /btw private', { preserve: true })).toBe('ordinary')
  expect([...store.values()].join('')).not.toContain('private')
})
