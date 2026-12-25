// @vitest-environment happy-dom
import type { ClientContext, ConversationCard, SettingsSection } from '@agnes/web-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createDesktopEvidenceImage } from '../src/conversation/DesktopEvidenceImage.js'
import { apply, type DesktopViewer } from '../src/index.js'
import { catalog } from '../src/locales/index.js'
import { desktopRow } from '../src/state/record.js'

const card = {
  kind: 'tool-inline',
  data: {
    node: {
      kind: 'tool',
      name: 'computer_use',
      status: 'completed',
      toolUseId: 'call',
      seq: 12,
      resultSeq: 14,
    },
    extId: desktopRow,
    payload: { title: 'Enter message', desktopRecord: { ref: 'opaque', v: 1, revision: 2 } },
  },
}
function store<T>(initial: T) {
  const callbacks = new Set<() => void>()
  return {
    getSnapshot: () => initial,
    subscribe(fn: () => void) {
      callbacks.add(fn)
      return () => callbacks.delete(fn)
    },
    set(value: T) {
      initial = value
      for (const fn of callbacks) fn()
    },
    count: () => callbacks.size,
  }
}
const t = (key: string) => catalog.en[key] ?? key
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const readiness = store({ status: 'ready', sessionId: 'one', epoch: 1 })
  const availability = store({
    availability: 'active',
    lifetime: 'profile',
    owner: 'owner',
    activationId: 'a',
  })
  const query = vi.fn()
  const host = document.createElement('div')
  const root = createRoot(host)
  cleanups.push(() => act(() => root.unmount()))
  let activity!: ConversationCard
  let settings!: SettingsSection
  apply({
    module: { rowId: desktopRow, packageId: '@agnes/computer-use' },
    availability,
    session: { readiness },
    locale: { register: vi.fn() },
    profile: { services: { query } },
    conversationCards: {
      register: (entry: ConversationCard) => {
        activity = entry
      },
    },
    settingsSections: {
      register: (entry: SettingsSection) => {
        settings = entry
      },
    },
  } as unknown as ClientContext)
  function click(label: string) {
    const button = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === label)
    expect(button).toBeDefined()
    act(() => button?.click())
  }
  return { host, root, activity, settings, readiness, availability, query, click }
}

it('matches only the desktop row with a valid native tool node and a closed record reference', () => {
  const { activity } = fixture()
  expect(activity.matches(card)).toBe(true)
  for (const patch of [
    { extId: 'ext:other/main' },
    { node: { ...card.data.node, name: 'bash' } },
    { payload: { ...card.data.payload, desktopRecord: { ...card.data.payload.desktopRecord, revision: 0 } } },
    {
      payload: {
        ...card.data.payload,
        desktopRecord: { ...card.data.payload.desktopRecord, authorized: true },
      },
    },
  ]) {
    expect(activity.matches({ ...card, data: { ...card.data, ...patch } })).toBe(false)
  }
})

it('opens only this node and hides the original view immediately on session switch', () => {
  const { activity, root, host, readiness, click } = fixture()
  const openRecord = vi.fn(() => true)
  const Activity = activity.component
  act(() => root.render(<Activity card={card} context={{ t, openRecord }} />))
  click('Open execution record')
  expect(openRecord).toHaveBeenCalledWith('one', 12, 14)
  act(() => readiness.set({ sessionId: 'two', epoch: 2, status: 'ready' }))
  expect(host.textContent).toBe('')
})

function macStatus() {
  return {
    runtime: 'ready',
    enabled: true,
    controlEpoch: 1,
    installation: {
      state: 'verified',
      installedBuild: 'v2',
      revision: 1,
      activeLeases: 0,
      otherOwners: 0,
      inFlightWrites: 0,
      cleanup: 'clear',
    },
    permissions: ['accessibility', 'screen_capture'].map((kind) => ({
      platform: 'darwin',
      kind,
      state: 'granted',
      helperBuild: 'v2',
      processEpoch: 2,
      revision: 1,
      checkedAt: '2026-12-21T00:00:00Z',
    })),
  }
}

it('refreshes on focus without losing the permission rows or restoring a stale grant', async () => {
  const { settings, root, host, query, availability } = fixture()
  const Section = settings.component
  const late = Promise.withResolvers<unknown>()
  const revoked = macStatus()
  revoked.runtime = 'limited'
  for (const p of revoked.permissions) if (p.kind === 'screen_capture') p.state = 'not_granted'
  query.mockResolvedValueOnce(macStatus()).mockReturnValueOnce(late.promise).mockResolvedValueOnce(revoked)
  await act(async () => root.render(<Section context={{ t }} />))
  expect(host.textContent).toContain('Ready')
  const focus = () =>
    act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
  await focus()
  expect(host.textContent).toContain('Checking desktop access')
  expect(host.textContent).not.toContain('Ready')
  expect(host.querySelectorAll('li')).toHaveLength(2)
  await focus()
  expect(host.textContent).toContain('Screen recording · Permission needed')
  await act(async () => late.resolve(macStatus()))
  expect(host.textContent).toContain('Limited access')
  expect(host.textContent).not.toContain('Ready')
  query.mockRejectedValueOnce(new Error('not available')).mockResolvedValueOnce({ state: 'ready' })
  await act(async () => availability.set({ ...availability.getSnapshot(), activationId: 'b' }))
  expect(host.textContent).toContain('Desktop permissions could not be verified')
  expect(host.textContent).not.toContain('Ready')
})

it.each(['missing', 'not required', 'old helper', 'restarted', 'empty'])(
  'does not show ready for %s Mac permission evidence',
  async (scenario) => {
    const { settings, root, host, query } = fixture()
    const Section = settings.component
    const view = macStatus()
    const screen = view.permissions.find((p) => p.kind === 'screen_capture')
    if (!screen) throw Error('Missing fixture permission')
    if (scenario === 'missing') view.permissions.pop()
    if (scenario === 'empty') view.permissions = []
    if (scenario === 'not required') screen.state = 'not_required'
    if (scenario === 'old helper') screen.helperBuild = 'v1'
    if (scenario === 'restarted') screen.processEpoch = 1
    query.mockResolvedValueOnce(view).mockRejectedValueOnce(new Error('private failure'))
    await act(async () => root.render(<Section context={{ t }} />))
    expect(host.textContent).toContain('Desktop permissions could not be verified')
    expect(host.textContent).not.toMatch(/Ready|private failure/)
  },
)

it('uses managed fallback for malformed permissions, discards stale checks and hides revoked settings', async () => {
  const { settings, root, host, query, availability, readiness } = fixture()
  const Section = settings.component
  const late = Promise.withResolvers<unknown>()
  query
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({ runtime: 'ready', permissions: 'granted' })
    .mockResolvedValueOnce({ state: 'failed' })
  await act(async () => root.render(<Section context={{ t }} />))
  await act(async () => readiness.set({ sessionId: 'two', epoch: 2, status: 'ready' }))
  expect(host.textContent).toContain('Managed service · Failed')
  await act(async () => late.resolve(macStatus()))
  expect(host.textContent).not.toContain('Ready')
  act(() => availability.set({ ...availability.getSnapshot(), availability: 'disabled' }))
  expect(host.textContent).toBe('')
})

function imageFixture() {
  let serial = 0
  const create = vi.fn((blob: Blob) => `blob:test-${blob.size}-${++serial}`)
  const revoke = vi.fn()
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = create
      static revokeObjectURL = revoke
    },
  )
  const scope = new AbortController()
  const image = {
    bytes: new Uint8Array([137, 80, 78, 71]),
    mime: 'image/png' as const,
    expiresAt: new Date(Date.now() + 5000).toISOString(),
  }
  const read = vi.fn(async (_selection: unknown, _signal: AbortSignal) => image)
  const Image = createDesktopEvidenceImage({ read, revoked: scope.signal, t })
  return { create, revoke, scope, image, read, Image }
}

it('mounts controlled images on demand and clears them on close, expiry or revision mismatch', async () => {
  vi.useFakeTimers()
  const { activity, root, host, click } = fixture()
  const Activity = activity.component
  const snapshot = {
    session: 'one',
    toolUseId: 'call',
    callSeq: 12,
    revision: 2,
    ref: 'opaque',
    way: 'background',
    dispatched: true,
    shots: [{ phase: 'before', state: 'available', expiresAt: new Date(Date.now() + 1000).toISOString() }],
  }
  const source = store(snapshot)
  const { Image, create, read, revoke } = imageFixture()
  const viewer: DesktopViewer = { ...source, Image, supportsMarkers: true }
  const context = { t, desktopViewer: viewer }
  act(() => root.render(<Activity card={card} context={context} />))
  expect(read).not.toHaveBeenCalled()
  expect(host.textContent).toContain('Dispatched')
  expect(host.textContent).not.toMatch(/Check the app|Outcome confirmed|unconfirmed|submit again|Completed/)
  for (const node of [
    { ...card.data.node, status: 'failed' },
    { ...card.data.node, computerAction: { action: 'click', errorCode: 'READBACK_FAILED' } },
    { ...card.data.node, computerAction: { action: 'click', outcome: 'unknown' } },
  ]) {
    const failed = { ...card, data: { ...card.data, node } }
    act(() => root.render(<Activity card={failed} context={context} />))
    expect(host.textContent).toContain('Outcome unconfirmed. Do not submit again.')
    expect(host.textContent).not.toMatch(/Check the app|Outcome confirmed/)
  }
  act(() => root.render(<Activity card={card} context={context} />))
  await act(async () => click('Screenshots'))
  const thumb = host.querySelector('img')
  expect(thumb?.src).toBe('blob:test-4-1')
  expect(create.mock.calls[0]?.[0].type).toBe('image/png')
  expect(read.mock.calls[0]?.[0]).toEqual({ phase: 'before', variant: 'thumb', markers: false })
  await act(async () => click('Enlarge'))
  expect(read.mock.calls[1]?.[0]).toEqual({ phase: 'before', variant: 'detail', markers: false })
  await act(async () => click('Show action markers'))
  expect(read.mock.calls[2]?.[0]).toEqual({ phase: 'before', variant: 'detail', markers: true })
  expect(revoke).toHaveBeenCalledWith('blob:test-4-2')
  click('Close detail')
  expect(revoke).toHaveBeenCalledWith('blob:test-4-3')
  expect(host.querySelector('img')).toBe(thumb)
  act(() => vi.advanceTimersByTime(1000))
  expect(host.textContent).toContain('Expired')
  expect(host.querySelector('img')).toBeNull()
  expect(revoke).toHaveBeenCalledWith('blob:test-4-1')
  act(() => source.set({ ...snapshot, revision: 1 }))
  expect(host.textContent).toContain('Permission expired')
  act(() => root.render(null))
  expect(source.count()).toBe(0)
})

it('never derives dispatch or success from legacy claims, screenshots or tool completion', () => {
  const { activity, root, host } = fixture()
  const Activity = activity.component
  const snapshot = {
    session: 'one',
    toolUseId: 'call',
    callSeq: 12,
    revision: 2,
    ref: 'opaque',
    way: 'background',
    shots: [{ phase: 'after', state: 'available', expiresAt: new Date(Date.now() + 30000).toISOString() }],
    outcome: 'confirmed',
  }
  const source = store<unknown>(snapshot)
  const context = { t, desktopViewer: { ...source, Image: () => null } }
  act(() => root.render(<Activity card={card} context={context} />))
  expect(host.textContent).toContain('Dispatch unknown')
  expect(host.textContent).toContain('Do not submit again')
  expect(host.textContent).not.toMatch(/Outcome confirmed|Not dispatched|Completed/)
  for (const dispatched of ['false', 1, null]) {
    act(() => source.set({ ...snapshot, dispatched }))
    expect(host.textContent).toContain('Permission expired')
    expect(host.textContent).not.toContain('Screenshots')
  }
})

it('aborts late reads on unmount and revocation, and never reopens a revoked scope', async () => {
  const { root, host } = fixture()
  const { Image, read, image, scope, create, revoke } = imageFixture()
  const late = Promise.withResolvers<typeof image>()
  read.mockReturnValueOnce(late.promise).mockReturnValueOnce(late.promise)
  const thumb = <Image phase="before" variant="thumb" markers={false} />
  act(() => root.render(thumb))
  act(() => root.render(null))
  expect(read.mock.calls[0]?.[1].aborted).toBe(true)
  await act(async () =>
    root.render(
      <>
        {thumb}
        <Image phase="after" variant="detail" markers={false} />
      </>,
    ),
  )
  expect(host.querySelector('img')).not.toBeNull()
  act(() => scope.abort())
  expect(read.mock.calls[1]?.[1].aborted).toBe(true)
  expect(host.querySelector('img')).toBeNull()
  expect(revoke).toHaveBeenCalledWith('blob:test-4-1')
  const pendingBytes = new Uint8Array([1, 2, 3])
  await act(async () => late.resolve({ ...image, bytes: pendingBytes }))
  expect(pendingBytes).toEqual(new Uint8Array(3))
  expect(create).toHaveBeenCalledTimes(1)
  act(() => root.render(null))
  act(() => root.render(thumb))
  expect(host.textContent).toBe('Permission expired')
  expect(read).toHaveBeenCalledTimes(3)
})

it('enforces byte expiry and disposes failed images without exposing reader errors', async () => {
  vi.useFakeTimers()
  const { root, host } = fixture()
  const { Image, read, image, create, revoke } = imageFixture()
  const show = async (key: string) =>
    act(async () => root.render(<Image key={key} phase="observation" variant="detail" markers={false} />))
  await show('first')
  act(() => vi.advanceTimersByTime(5000))
  expect(host.textContent).toBe('Expired')
  expect(revoke).toHaveBeenCalledWith('blob:test-4-1')
  await show('expired')
  expect(host.textContent).toBe('Expired')
  read.mockRejectedValueOnce(new Error('private details'))
  await show('denied')
  expect(host.textContent).toBe('Failed')
  const expiresAt = new Date(Date.now() + 2000).toISOString()
  for (const [key, invalid] of Object.entries({
    empty: { bytes: new Uint8Array() },
    oversized: { bytes: new Uint8Array(4 * 1024 * 1024 + 1) },
    activeContent: { mime: 'image/svg+xml' },
    invalidExpiry: { expiresAt: 'unknown' },
  })) {
    read.mockResolvedValueOnce({ ...image, expiresAt, ...invalid } as typeof image)
    await show(key)
    expect(host.textContent).toBe('Failed')
    expect(host.querySelector('img')).toBeNull()
  }
  expect(create).toHaveBeenCalledTimes(1)
  read.mockResolvedValueOnce({ ...image, expiresAt })
  await show('decode')
  act(() => {
    host.querySelector('img')?.dispatchEvent(new Event('error'))
  })
  expect(host.textContent).toBe('Failed')
  expect(revoke).toHaveBeenCalledWith('blob:test-4-2')
  act(() => root.render(null))
  expect(revoke).toHaveBeenCalledTimes(2)
})

it('drops expired and stale handoff actions and never treats an empty history as denial', async () => {
  vi.useFakeTimers()
  const { activity, host, root, click, readiness } = fixture()
  const Activity = activity.component
  const handoff = {
    state: 'waiting_for_user',
    reason: 'login',
    revision: 3,
    appName: 'Editor',
    expiresAt: new Date(Date.now() + 1000).toISOString(),
  }
  const snapshot = {
    session: 'one',
    toolUseId: 'call',
    callSeq: 12,
    ref: 'opaque',
    revision: 2,
    way: 'focus',
    shots: [],
    handoff,
  }
  const source = store(snapshot)
  const viewer: DesktopViewer = {
    ...source,
    Image: imageFixture().Image,
    HandoffControls: ({ revision }) => <button type="button">Check {revision}</button>,
  }
  const context = { t, desktopViewer: viewer }
  act(() => root.render(<Activity context={context} card={card} />))
  expect(host.textContent).not.toContain('Check 3')
  const running = {
    ...card,
    data: { ...card.data, node: { ...card.data.node, status: 'running', resultSeq: undefined } },
  }
  act(() => root.render(<Activity context={context} card={running} />))
  expect(host.textContent).toContain('Check 3')
  click('Screenshots')
  expect(host.textContent).toContain('No screenshots')
  expect(host.textContent).not.toContain('not authorized')
  act(() => source.set({ ...snapshot, handoff: { ...handoff, state: 'paused', revision: 4 } }))
  expect(host.textContent).toContain('Paused')
  expect(host.textContent).not.toContain('Check the app')
  expect(host.textContent).toContain('Check 4')
  expect(host.textContent).not.toContain('Check 3')
  act(() => source.set(snapshot))
  expect(host.textContent).not.toContain('Check 3')
  act(() => source.set({ ...snapshot, handoff: { ...handoff, state: 'paused', revision: 4 } }))
  act(() => vi.advanceTimersByTime(1000))
  expect(host.textContent).toContain('Expired')
  act(() => readiness.set({ status: 'history-only', sessionId: 'one', epoch: 2 }))
  act(() =>
    source.set({
      ...snapshot,
      handoff: { ...handoff, revision: 5, expiresAt: new Date(Date.now() + 1000).toISOString() },
    }),
  )
  expect(host.textContent).toContain('Sign in')
  expect(host.textContent).toContain('trusted local chat')
  expect(host.textContent).not.toContain('Check 5')
})

it('unmounts private images when switching record viewers or losing the session', async () => {
  const { activity, host, root, click, readiness } = fixture()
  const Activity = activity.component
  const snapshot = {
    session: 'one',
    toolUseId: 'call',
    callSeq: 12,
    ref: 'opaque',
    revision: 2,
    way: 'background',
    dispatched: false,
    shots: ['before', 'after'].map((phase) => ({
      phase,
      state: 'available',
      expiresAt: new Date(Date.now() + 5000).toISOString(),
    })),
  }
  const { Image, read, revoke } = imageFixture()
  const render = (viewer: DesktopViewer) =>
    act(async () => root.render(<Activity context={{ t, desktopViewer: viewer }} card={card} />))
  await render({ ...store(snapshot), Image })
  await act(async () => click('Screenshots'))
  await act(async () => click('Compare'))
  expect(host.querySelectorAll('img')).toHaveLength(4)
  expect(host.textContent).not.toContain('Show action markers')
  expect(host.textContent).toContain('Private')
  expect(host.textContent).toContain('Not dispatched')
  expect(host.textContent).not.toMatch(/Outcome confirmed|Do not submit again/)
  await render({ ...store(snapshot), Image })
  expect(revoke).toHaveBeenCalledTimes(4)
  expect(read).toHaveBeenCalledTimes(4)
  expect(host.querySelector('img')).toBeNull()
  await act(async () => click('Screenshots'))
  act(() => readiness.set({ status: 'ready', sessionId: 'two', epoch: 2 }))
  expect(revoke).toHaveBeenCalledTimes(6)
  expect(host.textContent).toBe('')
})

it('keeps safety prompts and interpolated values in the Chinese desktop card', () => {
  const { activity, host, root, click } = fixture()
  const Activity = activity.component
  const expiresAt = new Date(Date.now() + 30000).toISOString()
  const snapshot = {
    session: 'one',
    toolUseId: 'call',
    callSeq: 12,
    ref: 'opaque',
    revision: 2,
    way: 'focus',
    shots: [{ phase: 'before', state: 'available', expiresAt }],
    handoff: { state: 'waiting_for_user', reason: 'login', revision: 1, appName: '合成编辑器', expiresAt },
  }
  const source = store(snapshot)
  const context = {
    desktopViewer: { ...source, Image: () => null },
    t(key: string, vars: Readonly<Record<string, string | number>> = {}) {
      return catalog['zh-CN'][key].replace(/\{(\w+)\}/g, (_, name) => String(vars[name]))
    },
  }
  const pending = {
    ...card,
    data: { ...card.data, node: { ...card.data.node, status: 'awaiting_approval' } },
  }
  act(() => root.render(<Activity card={pending} context={context} />))
  expect(host.textContent).toContain('核对目标、全文和后果')
  expect(host.textContent).toContain('拒绝')
  expect(host.textContent).toContain('派发情况未知')
  expect(host.textContent).toContain('结果未确认，请勿重复提交')
  expect(host.textContent).not.toMatch(/核对原应用|核对应用现状|业务已确认/)
  expect(host.textContent).toContain('合成编辑器')
  expect(host.textContent).toContain('密码或验证码')
  click('查看图证')
  expect(host.textContent).toContain('另行同意')
  expect(host.textContent).toContain('1 分钟')
  expect(host.textContent).not.toContain('对比')
  act(() => source.set({ ...snapshot, shots: [{ phase: 'observation', state: 'available', expiresAt }] }))
  expect(host.textContent).toContain('观察')
  expect(host.textContent).not.toMatch(/派发|重复提交/)
  act(() => source.set({ ...snapshot, revision: 3 }))
  expect(host.textContent).toContain('许可已失效')
  expect(host.textContent).not.toContain('放大')
})
