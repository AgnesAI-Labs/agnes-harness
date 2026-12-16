/** @vitest-environment happy-dom */

import { expect, it, vi } from 'vitest'
import { createSideQuestions, parseSideQuestion } from '../src/app/side-question.js'
import { ComposerDrafts } from '../src/composer-drafts.js'

function fixture() {
  const session = { id: 'one' }
  const pending = Promise.resolve({ text: 'stale', model: 'test' })
  const btw = vi.fn((_id: string, _question: string, _options: { signal: AbortSignal }) => pending)
  let draft = '/btw text'
  const context = {
    client: { session: { btw } },
    current: session,
    connected: true,
    composerDraftKey: 'test-draft',
    composerRuntime: {
      getDraft: () => draft,
      setDraft: (s: string) => {
        draft = s
      },
      getAttachmentBlocks: () => [],
      getDraftReferences: () => ({ files: [], skills: [] }),
      hasPendingImages: () => false,
    },
    references: { getSnapshot: () => [] as string[] },
    t: (k: string) => k,
  }
  const side = createSideQuestions(context as unknown as Parameters<typeof createSideQuestions>[0], vi.fn())
  return { side, context, btw, pending, composer: context.composerRuntime }
}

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
