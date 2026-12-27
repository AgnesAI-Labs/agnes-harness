import { createWindowTargets } from '@agnes/cua'
import { expect, it } from 'vitest'
import { consoleSession, inspect } from '../src/console.js'
import { app, document, replacements, windowLab } from './fixtures/window-lab.js'

const list = { method: 'listWindows', params: app } as const

it('06 replays both WindowLab navigations and a failed enumeration without reusing observations', async () => {
  const lab = windowLab()
  const { windowId } = document.row
  const read = () => inspect(lab.act, app.appHandle, windowId)
  const enumerate = () => lab.act(list)
  const seen = new Set<string>()
  async function sample() {
    for (let i = 0; i < 20; i++) {
      const [row] = await enumerate()
      expect(row?.windowId).toBe(windowId)
      const state = await read()
      expect(state.windows).toEqual([row])
      expect(seen.has(state.snapshotId)).toBe(false)
      seen.add(state.snapshotId)
      expect(state.elements.filter((e) => e.focused).map((e) => e.elementId)).toEqual(['control'])
    }
  }

  expect(await enumerate()).toEqual([document.row])
  await sample()
  const old = await read()
  const invoke = (snapshotId: string) =>
    lab.act({ method: 'invoke', params: { ...app, windowId, snapshotId, elementId: 'control' } })
  lab.navigate()
  const next = await read()
  expect(next.snapshotId).not.toBe(old.snapshotId)
  expect(next.windows[0]).toMatchObject({ windowId, title: 'Lab · Next', bounds: { x: 165 } })
  await expect(invoke(old.snapshotId)).rejects.toThrow('STALE_TARGET')
  await sample()

  const last = await read()
  lab.navigate()
  expect(await enumerate()).toMatchObject([{ windowId, title: 'Lab · Next · Next', bounds: { x: 180 } }])
  await expect(invoke(last.snapshotId)).rejects.toThrow('STALE_TARGET')
  const beforeFault = await read()
  lab.failNextList()
  await expect(enumerate()).rejects.toThrow('UNAVAILABLE')
  await expect(invoke(beforeFault.snapshotId)).rejects.toThrow('STALE_TARGET')
  const recovered = await read()
  expect(recovered.windowId).toBe(windowId)
  expect(recovered.snapshotId).not.toBe(beforeFault.snapshotId)
  expect(lab.writes).toEqual([])
  expect(await enumerate()).toEqual(recovered.windows)
})

it('06 records a focus change separately from identity and rejects the superseded control', async () => {
  const lab = windowLab()
  const { windowId } = document.row
  await lab.act(list)
  const before = await inspect(lab.act, app.appHandle, windowId)
  lab.blur()
  const after = await inspect(lab.act, app.appHandle, windowId)
  expect(before.elements[0]?.focused).toBe(true)
  expect(after.elements.some((node) => node.focused)).toBe(false)
  expect(after.windows).toEqual(before.windows)
  expect(after.snapshotId).not.toBe(before.snapshotId)
  await expect(
    lab.act({
      method: 'invoke',
      params: { ...app, windowId, snapshotId: before.snapshotId, elementId: 'control' },
    }),
  ).rejects.toThrow('STALE_TARGET')
  expect(lab.writes).toEqual([])
})

it('06 drops the previous selection on relist and only submits the refreshed control', async () => {
  const lab = windowLab()
  const commands = ['use 1', 'windows', 'press 1', 'use 1', 'press 1', 'stop']
  await consoleSession(
    lab.act,
    app.appHandle,
    async () => {
      const command = commands.shift()
      if (!command) throw Error('unexpected prompt')
      if (command === 'windows') lab.navigate()
      return command
    },
    () => {},
  )
  expect(lab.writes).toEqual([
    {
      ...app,
      windowId: document.row.windowId,
      snapshotId: lab.observations[1]?.snapshotId,
      elementId: 'control',
    },
  ])
})

it.each(replacements)('06 → 38 retires the old token after $reason', ({ replacement }) => {
  const refs = createWindowTargets(() => {})
  const original = document.row
  const restarted = replacement.start !== document.start
  expect(replacement.cg).toBe(document.cg)
  expect([replacement.start, replacement.ax]).not.toEqual([document.start, document.ax])
  const twin = { ...original, windowId: 'twin' }
  refs.begin(list)([original, twin])
  const pending = refs.begin(list)
  expect(() => refs.resolve('activate', [original, twin])).toThrow('AMBIGUOUS')
  if (restarted) refs.clear()
  refs.begin(list)(restarted ? [replacement.row] : [twin, replacement.row])
  expect(() => pending([original])).toThrow('STALE_TARGET')
  expect(() => refs.require(original.windowId, 'invoke')).toThrow('STALE_TARGET')
  expect(refs.has(twin.windowId)).toBe(!restarted)
  refs.require(replacement.row.windowId, 'getState')
})
