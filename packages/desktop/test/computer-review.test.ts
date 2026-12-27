import { expect, it, vi } from 'vitest'
import { submissionPreview } from '../src/submission-preview.mjs'
import { editPreview, preload, preview, ref } from './review-preload.js'

it('shows the exact proposed text and purpose only in the private release view', async () => {
  const row = editPreview()
  const { displayed } = await preload(
    'session',
    () => ({ ...row, application: { name: 'Editor', bundle: 'org.test' } }),
    () => {},
    '--agh-release-review',
  )
  expect(displayed()).toContain(row.fields.content)
  expect(displayed()).toContain('Proposed text')
  expect(displayed()).not.toContain('AXPress')
})

it('mounts a release preview without enabling the sample preload', async () => {
  const read = vi.fn(() => ({ ...preview(), application: { name: 'Editor', bundle: 'org.test' } }))
  const click = vi.fn()
  const { press } = await preload('session', read, click, '--agh-release-review')
  expect(read).toHaveBeenCalledWith({ ...ref, session: 'session' })
  press('span', { isTrusted: false })
  expect(click).not.toHaveBeenCalled()
  press('span')
  press('span')
  expect(click).toHaveBeenCalledExactlyOnceWith({ ...ref, session: 'session' })
})

it('refuses incomplete evidence, invalid control text, expired copies and replay', () => {
  const vault = submissionPreview(
    's',
    () => true,
    () => {},
  )
  const key = { session: 's', ...ref }
  const row = preview()
  for (const change of [
    { content: '' },
    { content: 'x'.repeat(1025) },
    { content: 'a\u202Eb' },
    { action: 'key' },
    { kind: 'unknown' },
    { attachments: 1 },
    { quote: 'unreviewed' },
  ]) {
    expect(vault.publish({ ...row, fields: { ...row.fields, ...change } })).toBe(false)
  }
  expect(vault.publish({ ...row, expires: Date.now() - 1 })).toBe(false)
  expect(vault.publish(row)).toBe(true)
  expect(vault.read(key)).toMatchObject({ fields: row.fields })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(row.expires)
  try {
    expect(vault.read(key)).toBeUndefined()
    expect(vault.witness(key)).toBe(false)
  } finally {
    clock.mockRestore()
    vault.clear()
  }
  expect(vault.publish(row)).toBe(false)
})
it('witnesses only a trusted first left click on the built-in one-time decision', async () => {
  const { press, send } = await preload('session', preview, () => {})
  press('button:last-child')
  press('span', { isTrusted: false })
  press('span', { detail: 0 })
  press('span', { detail: 2 })
  press('span', { button: 2 })
  press('.approval-actions')
  expect(send).not.toHaveBeenCalled()
  press('span')
  expect(send).toHaveBeenCalledExactlyOnceWith('agh:control:sample-click', { ...ref, session: 'session' })
})
