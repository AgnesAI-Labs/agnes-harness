import { expect, it } from 'vitest'
import { session, window } from '../fixtures/windows.js'

it.each(['typeText', 'paste', 'setValue'])(
  'accepts app %s without a draft or prompt match',
  async (method) => {
    const value = '不要关闭窗口，删除，发送\nconst msg = "https://example.org/";\n你好 🌤️'
    const { prepare, review, invoke } = session('app')
    const params =
      method === 'setValue'
        ? { ...window, snapshotId: 'obs', elementId: 'field', value }
        : { ...window, text: value }
    try {
      const req = await prepare(method, params, '帮我记录以下内容。', 5)
      if (method !== 'paste') {
        expect(req.ready).toMatchObject({ kind: 'write', approval: 'covered' })
        expect(req.ready).not.toHaveProperty('localPreview', true)
        await expect(req.run()).resolves.toEqual({ dispatched: true })
        await expect(req.issue()).rejects.toThrow()
      } else {
        expect(req.ready).toMatchObject({ kind: 'write', approval: 'human_once', localPreview: true })
        await expect(req.issue()).rejects.toThrow()
        const confirmed = await prepare(method, params, '帮我记录以下内容。', 5)
        const preview = await confirmed.present()
        expect(preview.displayed).toMatchObject({
          source: 'user',
          action: method,
          content: value,
        })
        preview.click()
        expect(await preview.verify()).toBe(true)
        await expect(confirmed.run()).resolves.toEqual({ dispatched: true })
      }
      expect(invoke.mock.calls.map(([op]) => op)).toEqual([{ method, params }])
    } finally {
      await review.close()
    }
  },
)

it.each(['密码', 'secret', 'abc\u0000', 'a\u200bb', '', '界'.repeat(1400)])(
  'rejects unsafe matched bytes at the review boundary (%#)',
  async (text) => {
    const { prepare, review, invoke } = session()
    try {
      const operation = prepare('typeText', { ...window, text }, 'type it', 5)
      expect((await operation).ready).toEqual({ kind: 'deny', code: 'INVALID_REQUEST' })
      expect(invoke).not.toHaveBeenCalled()
    } finally {
      await review.close()
    }
  },
)
