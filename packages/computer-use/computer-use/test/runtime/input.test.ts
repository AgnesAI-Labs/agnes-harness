import { expect, it } from 'vitest'
import { session, window } from '../fixtures/windows.js'

it.each([
  '不要粘贴「hello」',
  '不要输入「hello」',
  '不要在备忘录中输入「你好」',
  '禁止向当前文档写入「你好」',
  '这只是一个示例，请勿实际输入「你好」',
  '示例：输入「你好」',
  '如果需要，输入「你好」',
  '打开文档，但不要立即输入「你好」',
  '请在文档中避免输入「你好」',
  '请勿在当前字段填入hello',
  'do not actually type "hello"',
  'For example, type "hello"',
  'never open an editor and type hello',
  'write a poem, but do not actually type "hello"',
  'write a poem, then paste hello',
  '请写一首诗，但不要写入文档',
  '输入「你好」只是示例',
  '输入「你好',
  'inspect',
  'do not type "hello"',
  'type "one" then type "two"',
  'paste text',
  '输入「密码」',
  'type "secret"',
  'type "abc\u0000"',
  '输入「」',
  'type "a\u200bb"',
  'paste "a" then paste "b"',
])('does not derive permission from a message or an unrelated proposal %s', async (text) => {
  const { prepare, invoke, review } = session('app')
  try {
    for (const draft of [undefined, { seq: 6, text: 'replacement' }]) {
      const { ready } = await prepare('typeText', { ...window, text: 'untrusted page bytes' }, text, 5, draft)
      expect(ready).toEqual({ kind: 'deny', code: 'NO_DRAFT' })
    }
    expect(invoke).not.toHaveBeenCalled()
  } finally {
    await review.close()
  }
})

it.each(['密码', 'secret', 'abc\u0000', 'a\u200bb', '', '界'.repeat(1400)])(
  'rejects unsafe matched bytes at the review boundary (%#)',
  async (text) => {
    const { prepare, review, invoke } = session()
    try {
      const operation = prepare('typeText', { ...window, text }, text, 5)
      expect((await operation).ready).toEqual({ kind: 'deny', code: 'NO_DRAFT' })
      expect(invoke).not.toHaveBeenCalled()
    } finally {
      await review.close()
    }
  },
)

it.each(['typeText', 'paste', 'setValue'])(
  'binds app %s to verbatim source bytes and previews only clipboard writes',
  async (method) => {
    const value = '不要关闭窗口，删除，发送\nconst msg = "https://example.org/";\n你好 🌤️'
    const { prepare, review, invoke } = session('app')
    const params =
      method === 'setValue'
        ? { ...window, snapshotId: 'obs', elementId: 'field', value }
        : { ...window, text: value }
    try {
      for (const text of [
        '帮我记录以下内容。',
        '将指定内容填入当前编辑区域。',
        'Write a note.',
        'do not paste',
      ]) {
        for (const seq of [5, Infinity]) {
          const stale = await prepare(method, params, text, 5, { text: value, seq })
          expect(stale.ready).toEqual({ kind: 'deny', code: 'NO_DRAFT' })
        }
        for (const direct of [true, false]) {
          const req = await prepare(
            method,
            params,
            direct ? text + value : text,
            5,
            direct ? undefined : { seq: 6, text: value },
          )
          if (method !== 'paste') {
            expect(req.ready).toMatchObject({ kind: 'write', approval: 'covered' })
            expect(req.ready).not.toHaveProperty('localPreview', true)
            await expect(req.run()).resolves.toEqual({ dispatched: true })
            await expect(req.issue()).rejects.toThrow()
            continue
          }
          expect(req.ready).toMatchObject({ kind: 'write', approval: 'human_once', localPreview: true })
          await expect(req.issue()).rejects.toThrow()
          const confirmed = await prepare(
            method,
            params,
            direct ? text + value : text,
            5,
            direct ? undefined : { seq: 6, text: value },
          )
          const preview = await confirmed.present()
          expect(preview.displayed).toMatchObject({
            source: direct ? 'user' : 'proposal',
            action: method,
            content: value,
          })
          preview.click()
          expect(await preview.verify()).toBe(true)
          await expect(confirmed.run()).resolves.toEqual({ dispatched: true })
        }
      }
      expect(invoke.mock.calls.map(([op]) => op)).toEqual(Array(8).fill({ method, params }))
    } finally {
      await review.close()
    }
  },
)
