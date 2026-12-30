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
      expect(req.ready).toMatchObject({ kind: 'write', approval: 'covered' })
      expect(req.ready).not.toHaveProperty('localPreview', true)
      await expect(req.run()).resolves.toEqual({ dispatched: true })
      await expect(req.issue()).rejects.toThrow()
      expect(invoke.mock.calls.map(([op]) => op)).toEqual([{ method, params }])
    } finally {
      await review.close()
    }
  },
)

it.each(['密码', 'secret', 'abc\u0000', 'a\u200bb', '', '界'.repeat(1400)])(
  'rejects unsafe matched bytes at the review boundary (%#)',
  async (text) => {
    const { prepare, review, invoke } = session('app')
    try {
      for (const method of ['typeText', 'paste']) {
        const operation = await prepare(method, { ...window, text }, 'type it', 5)
        expect(operation.ready).toEqual({ kind: 'deny', code: 'INVALID_REQUEST' })
      }
      expect(invoke).not.toHaveBeenCalled()
    } finally {
      await review.close()
    }
  },
)
