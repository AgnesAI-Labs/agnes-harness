/** @vitest-environment happy-dom */
import type { SessionWorkspaceEntry } from '@agnes/protocol'
import { flushSync } from 'react-dom'
import { expect, it, vi } from 'vitest'
import { workbenchSessionView } from '../src/workbench/file-read-scope.js'
import { act, deferred } from './workbench-act.js'
import {
  createDirectoryBatchFixture,
  directory,
  listing,
  refresh,
  response,
  row,
} from './workbench-directory-batches-fixture.js'

const fixture = createDirectoryBatchFixture()
const { endpoint, show, query, click, unmount } = fixture
const testTimeout = 30_000
const poll = { interval: 1, timeout: testTimeout }

it.each([1, 20, 200])(
  'measures expand and refresh across %i opened directories',
  async (count) => {
    const timings = process.env.AGH_WORKSPACE_LIST_TIMINGS === '1'
    for (const supported of [false, true]) {
      const source = await endpoint({ batch: supported, listCancellation: supported })
      const view = workbenchSessionView(source.session)
      const names = Array.from({ length: count }, (_, index) => `d${index}`)
      const folders = names.map(directory)
      const file: SessionWorkspaceEntry = { name: 'entry.ts', kind: 'file' }
      const lists = (path: string) => listing(path, path ? [file] : folders)
      source.setLists(lists)
      await show(view)
      source.calls.length = 0
      source.resetPeak()
      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
      source.setBatchReply(async (items) => {
        await wait(5)
        return response(items, lists)
      })
      source.setListReply(async (path) => {
        await wait(5)
        return lists(path)
      })
      const buttons = fixture.host.querySelectorAll<HTMLElement>('[data-testid="workspace-file"]')
      const start = performance.now()
      await act(async () =>
        flushSync(() => {
          for (const button of buttons) button.click()
        }),
      )
      await vi.waitFor(() => expect(query(row('d0/entry.ts'))).not.toBeNull(), poll)
      const firstExpanded = performance.now() - start
      await vi.waitFor(() => expect(query(refresh)?.getAttribute('aria-busy')).toBe('false'), poll)
      expect(query(row(`d${count - 1}/entry.ts`))).not.toBeNull()
      const expanded = {
        rpc: source.calls.length,
        peak: source.peak(),
        firstMs: firstExpanded,
        roundMs: performance.now() - start,
      }
      expect(expanded.rpc).toBe(supported ? Math.ceil(count / 4) : count)
      expect(expanded.peak).toBe(Math.min(4, count))

      const delay = (path: string) => (path === 'd0' ? 28 : 5)
      // Rendering the click can outlast a reply timer. Hold the replies until the cleared tree
      // has been observed, so the refreshed rows cannot replace it first.
      const cleared = deferred<void>()
      const reply = async (ms: number) => {
        await Promise.all([wait(ms), cleared.promise])
      }
      source.setBatchReply(async (items) => {
        await reply(Math.max(...items.map(({ path }) => delay(path))))
        return response(items, lists)
      })
      source.setListReply(async (path) => {
        await reply(delay(path))
        return lists(path)
      })
      source.calls.length = 0
      source.resetPeak()
      const refreshedAt = performance.now()
      await click(refresh)
      expect(query(row('d0'))).toBeNull()
      cleared.resolve()
      await vi.waitFor(() => expect(query(row('d0'))).not.toBeNull(), poll)
      const firstMs = performance.now() - refreshedAt
      await vi.waitFor(() => expect(query(refresh)?.getAttribute('aria-busy')).toBe('false'), poll)
      const refreshed = {
        rpc: source.calls.length,
        peak: source.peak(),
        firstMs,
        roundMs: performance.now() - refreshedAt,
      }
      expect(query(row(`d${count - 1}/entry.ts`))).not.toBeNull()
      expect(source.calls.flatMap(({ items }) => items.map(({ path }) => path)).sort()).toEqual([
        '',
        ...names.sort(),
      ])
      expect(refreshed.peak).toBe(Math.min(4, count + 1))
      expect(refreshed.rpc).toBe(supported ? 2 + Math.ceil(Math.max(0, count - 3) / 4) : count + 1)
      if (supported) expect(source.calls[0]?.items.map(({ path }) => path)).toEqual([''])
      if (timings)
        console.log('Workspace directory timings', JSON.stringify({ count, supported, expanded, refreshed }))
      await unmount()
      await source.session.client.close()
    }
  },
  testTimeout,
)
