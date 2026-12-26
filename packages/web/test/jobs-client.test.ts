/** @vitest-environment happy-dom */
import type { Client } from '@agnes/sdk/browser'
import { jobsSessions } from '@agnes/web-admin/settings/jobs-api'
import { JobsPanel } from '@agnes/web-admin/settings/jobs-panel'
import { workbenchPanels } from '@agnes/web-client'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { bindJobsClient, registerJobsClientContribution } from '../src/client-modules/jobs.js'

const createdAt = '2026-10-20T00:00:00Z'
const row = (sessionId: string) => ({ sessionId, title: sessionId, createdAt })
type Page = {
  items: (ReturnType<typeof row> & { cwd?: string; archived?: boolean })[]
  next?: string
}

function bind(id: string, ...pages: (Page | Error | (() => Promise<Page>))[]) {
  const requests: { limit: number; cursor?: string }[] = []
  const client = {
    session: {
      async list(request: (typeof requests)[number]) {
        requests.push(request)
        const page = pages.shift()
        if (!page) throw new Error('Unexpected page request')
        if (page instanceof Error) throw page
        return typeof page === 'function' ? page() : page
      },
    },
  } as unknown as Client
  const dispose = bindJobsClient({
    client,
    current: () => id,
    untitled: (sessionId, date) => `${sessionId} at ${date}`,
  })
  onTestFinished(dispose)
  return { dispose, requests }
}

it.each(['', 'b', 'a'])('keeps the ordered picker rows and stops at final cursor "%s"', async (next) => {
  const { requests } = bind(
    'one',
    {
      items: [
        { ...row('one'), cwd: '/projects/first/' },
        { ...row('hidden'), archived: true },
      ],
      next: 'a',
    },
    { items: [{ ...row('two'), title: '', cwd: 'C:\\projects\\second\\' }], next: 'b' },
    { items: [row('three')], next },
  )
  await expect(jobsSessions().list()).resolves.toEqual([
    { id: 'one', title: 'one', workspace: 'first', createdAt },
    { id: 'two', title: `two at ${createdAt}`, workspace: 'second', createdAt },
    { id: 'three', title: 'three', workspace: '', createdAt },
  ])
  expect(requests).toEqual([{ limit: 500 }, { limit: 500, cursor: 'a' }, { limit: 500, cursor: 'b' }])
})

it('follows archived-only pages and pauses at the current session until the switcher opens', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { requests } = bind(
    'two',
    { items: [{ ...row('hidden'), archived: true }], next: 'a' },
    { items: [{ ...row('two'), title: '', cwd: 'C:\\projects\\second\\' }], next: 'b' },
    { items: [row('three')] },
  )
  const api = { read: vi.fn(async () => ({ jobs: [], completions: [] })), control: vi.fn() }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(async () => root.render(createElement(JobsPanel, { api })))
    expect(requests).toEqual([{ limit: 500 }, { limit: 500, cursor: 'a' }])
    expect(api.read).toHaveBeenCalledWith('two', undefined)
    const toggle = host.querySelector<HTMLElement>('[data-testid="jobs-session-context-toggle"]')
    expect(toggle?.textContent).toContain(`two at ${createdAt}`)
    await act(async () => toggle?.click())
    expect(requests.at(-1)).toEqual({ limit: 500, cursor: 'b' })
    expect(host.querySelector('[data-testid="jobs-session"]')?.textContent).toContain('second')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('propagates page failures and retries from the beginning with fresh cursors', async () => {
  const failure = new Error('Page unavailable')
  const { requests } = bind(
    'one',
    { items: [row('partial')], next: 'a' },
    failure,
    { items: [row('one')], next: 'a' },
    { items: [row('two')] },
  )
  const sessions = jobsSessions()
  await expect(sessions.list()).rejects.toBe(failure)
  expect((await sessions.list()).map((item) => item.id)).toEqual(['one', 'two'])
  expect(requests.map(({ cursor }) => cursor)).toEqual([undefined, 'a', undefined, 'a'])
})

it.each([
  { action: 'dispose', next: 'more' },
  { action: 'dispose', next: '' },
  { action: 'replace', next: 'more' },
  { action: 'replace', next: '' },
])('rejects an in-flight list after $action with next "$next"', async ({ action, next }) => {
  let started!: () => void
  const waiting = new Promise<void>((resolve) => {
    started = resolve
  })
  let finish!: (page: Page) => void
  const pending = () =>
    new Promise<Page>((resolve) => {
      finish = resolve
      started()
    })
  const first = action === 'replace' ? [{ items: [row('partial')], next: 'second' }] : []
  const old = bind('old', ...first, pending, { items: [row('extra')] })
  const sessions = jobsSessions()
  const result = sessions.list()
  await waiting
  const replacement = action === 'replace' ? bind('new', { items: [row('new')] }) : undefined
  if (!replacement) old.dispose()
  finish({ items: [row('old')], next })
  await expect(result).rejects.toThrow()
  expect(old.requests.map(({ cursor }) => cursor)).toEqual(replacement ? [undefined, 'second'] : [undefined])
  if (!replacement) {
    await expect(sessions.list()).rejects.toThrow('unavailable')
    bind('new', { items: [row('new')] })
  } else {
    expect(replacement.requests).toEqual([])
  }
  old.dispose()
  expect((await sessions.list()).map((item) => item.id)).toEqual(['new'])
})

it.each([1, 30, 75])('stops naming and rejects old rows when session %i replaces the source', async (at) => {
  const items = Array.from({ length: 75 }, (_, index) => ({ ...row(`old-${index + 1}`), title: '' }))
  const named: string[] = []
  const dispose = bindJobsClient({
    client: { session: { list: async () => ({ items }) } } as unknown as Client,
    current: () => 'old',
    untitled: (id) => {
      named.push(id)
      if (id === `old-${at}`) bind('new', { items: [row('new')] })
      return 'Old title'
    },
  })
  onTestFinished(dispose)
  const sessions = jobsSessions()
  await expect(sessions.list()).rejects.toThrow()
  expect(named).toEqual(items.slice(0, at).map((item) => item.sessionId))
  expect((await sessions.list()).map((item) => item.id)).toEqual(['new'])
})

it('preserves a replacement bound synchronously by a terminal removal listener', async () => {
  const old = bind('old')
  let replacement: ReturnType<typeof bind> | undefined
  const unsubscribe = workbenchPanels.subscribe(() => {
    if (!workbenchPanels.get('terminal')) replacement = bind('new', { items: [row('new')] })
  })
  try {
    old.dispose()
  } finally {
    unsubscribe()
  }
  old.dispose()
  expect(workbenchPanels.get('terminal')).toBeDefined()
  expect((await jobsSessions().list()).map((item) => item.id)).toEqual(['new'])
  replacement?.dispose()
  expect(workbenchPanels.get('terminal')).toBeUndefined()
})

it.each(['old', 'new'])(
  'keeps the same terminal only for the current binding when releasing %s first',
  async (first) => {
    const old = bind('old')
    const terminal = workbenchPanels.get('terminal')
    expect(terminal).toBeDefined()
    const current = bind('new')
    const sessions = jobsSessions()
    expect(workbenchPanels.get('terminal')).toBe(terminal)
    if (first === 'old') {
      old.dispose()
      expect(sessions.current()).toBe('new')
      expect(workbenchPanels.get('terminal')).toBe(terminal)
    }
    current.dispose()
    expect(sessions.current()).toBeUndefined()
    await expect(sessions.list()).rejects.toThrow('unavailable')
    expect(workbenchPanels.get('terminal')).toBeUndefined()
    if (first === 'new') old.dispose()
  },
)

it('leaves a separately registered terminal with its original owner across rebinds', () => {
  const release = registerJobsClientContribution()
  onTestFinished(release)
  const terminal = workbenchPanels.get('terminal')
  const old = bind('old')
  const current = bind('new')
  old.dispose()
  current.dispose()
  expect(workbenchPanels.get('terminal')).toBe(terminal)
})
