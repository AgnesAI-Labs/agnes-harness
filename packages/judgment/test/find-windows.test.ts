import { expect, it } from 'vitest'
import { cooperate, preparation } from '../src/preparation.js'
import { findWindows as steps } from '../src/uses/find-windows.js'

const findWindows = (text: string, query: string) =>
  cooperate(steps(text, query), preparation(new AbortController().signal, Infinity))

it('honors cancellation during short-line window construction after redaction', async () => {
  const controller = new AbortController()
  const pending = cooperate(
    steps('12\n'.repeat(200000), 'public', []),
    preparation(controller.signal, Infinity),
  )
  controller.abort()
  await expect(pending).rejects.toThrow()
})

it('keeps complete original lines within 8 KiB and original line coordinates', async () => {
  const text = `${'a'.repeat(4095)}\n${'b'.repeat(4095)}\nneedle\ntail\n`
  const windows = await findWindows(text, 'needle')
  expect(windows[0]).toMatchObject({
    startLine: 3,
    endLine: 4,
    start: 8192,
    end: 8204,
    fragment: false,
    text: 'needle\ntail\n',
  })
  expect(windows.every((w) => new TextEncoder().encode(w.text).length <= 8192)).toBe(true)
})

it('splits long UTF-8 lines without broken code points and caps selected windows at 24', async () => {
  const windows = await findWindows('界'.repeat(100000), '界')
  expect(windows).toHaveLength(24)
  expect(windows[0]).toMatchObject({ startLine: 1, endLine: 1, start: 0, end: 2730, fragment: true })
  expect(windows[0]?.text).toBe('界'.repeat(2730))
  expect(
    windows.every((w) => !w.text.includes('\uFFFD') && new TextEncoder().encode(w.text).length <= 8192),
  ).toBe(true)
})

it('redacts full source context before clipping summaries or line fragments', async () => {
  const secret = `password="${'hidden-'.repeat(3000)}"\nneedle safe\n`
  const windows = await findWindows(secret, 'hidden')
  expect(windows[1]?.start).toBe(8192)
  for (const window of windows) {
    expect(window.text).not.toContain('hidden')
    expect(window.summary).not.toContain('hidden')
    expect(window.summary.length).toBeLessThanOrEqual(256)
    expect(window.text.length).toBeLessThanOrEqual(window.end - window.start)
  }
  expect(windows.at(-1)?.text).toContain('needle safe')
})

it('does not pull characters beyond original 256-character summary after shrinking a secret', async () => {
  const source = `token=${'s'.repeat(300)}\nDO-NOT-PULL-INTO-SUMMARY\n`
  const [window] = await findWindows(source, 'token')
  expect(window?.summary).not.toContain('DO-NOT-PULL')
  expect(window?.summary).not.toContain('ssss')
  expect(window?.summary.length).toBeLessThanOrEqual(256)
})

it('selects the 24 most relevant windows with deterministic ties in source order', async () => {
  const text = Array.from(
    { length: 30 },
    (_, i) => `${i === 29 ? 'needle' : 'plain'} ${String(i).padStart(2, '0')}${'x'.repeat(8181)}\n`,
  ).join('')
  const windows = await findWindows(text, 'needle')
  expect(windows).toHaveLength(24)
  expect(windows[0]?.startLine).toBe(30)
  expect(windows[1]?.startLine).toBe(1)
  expect(windows[23]?.startLine).toBe(23)
})
