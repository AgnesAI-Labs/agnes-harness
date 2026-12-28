import { EventEmitter } from 'node:events'
import { validateAgainst } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'

// The distributed plugin is plain ESM and is tested through its public runtime behavior.
const { BrowserRuntime } = await import(
  new URL('../bundled-plugins/browser/src/runtime.mjs', import.meta.url).href
)
const { browserHostKey, requireBrowserSandboxUser } = await import(
  new URL('../bundled-plugins/browser/src/launcher.mjs', import.meta.url).href
)
const { browserUrl, browserInstructions, failure } = await import(
  new URL('../bundled-plugins/browser/src/policy.mjs', import.meta.url).href
)
const { showPage, showView, selectView, showPages, acceptInput } = await import(
  new URL('../bundled-plugins/browser/src/streams.mjs', import.meta.url).href
)
const pinnedStreams = new URL('../bundled-plugins/browser/src/streams.mjs', import.meta.url)
pinnedStreams.search = '?session-composition'
const { selectView: selectPinnedView } = await import(pinnedStreams.href)
const { parameters } = await import(
  new URL('../bundled-plugins/browser/src/contracts.mjs', import.meta.url).href
)
const { main, watchBrowserTool } = await import(
  new URL('../bundled-plugins/browser/index.mjs', import.meta.url).href
)
const { interact, admitInteraction } = await import(
  new URL('../bundled-plugins/browser/src/interaction.mjs', import.meta.url).href
)
const pinnedInteraction = new URL('../bundled-plugins/browser/src/interaction.mjs', import.meta.url)
pinnedInteraction.search = '?session-composition'
const { admitInteraction: admitPinnedInteraction } = await import(pinnedInteraction.href)

it('prepares interaction without takeover, rejects foreign/stale input and preserves control across lease renewal', async () => {
  const { runtime, session, pages } = fixture()
  const page = await runtime.act(session, { action: 'open', url: 'http://localhost/' })
  const foreign = fixture()
  const other = await foreign.runtime.act(
    { key: 'other', lane: 'main' },
    { action: 'open', url: 'http://localhost/' },
  )
  const open = (grantId = 'grant', activeRuntime = runtime) => {
    const abort = new AbortController()
    let receive!: (frame: unknown) => void
    const responses: Record<string, any>[] = []
    interact(
      activeRuntime,
      {},
      {
        scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
        actor: { id: 'viewer' },
        control: { grantId, expiresAt: Date.now() + 30_000 },
        signal: abort.signal,
        stream: {
          onFrame(fn: typeof receive) {
            receive = fn
          },
          onDisconnect() {},
          send(frame: Record<string, any>) {
            responses.push(frame)
          },
        },
      },
    )
    let id = 0
    return {
      abort,
      async send(frame: object) {
        const requestId = ++id
        receive({ ...frame, id: requestId })
        await vi.waitFor(() => expect(responses.some((r) => r.id === requestId)).toBe(true))
        return responses.find((r) => r.id === requestId)!
      },
    }
  }
  // A native lease cannot be reused in another activation of this plugin.
  expect(() => open()).toThrow(expect.objectContaining({ code: 'DENIED' }))
  expect(() => admitInteraction(runtime, { grantId: 'expired', expiresAt: Date.now() - 1 })).toThrow(
    expect.objectContaining({ code: 'DENIED' }),
  )
  admitPinnedInteraction(runtime, { grantId: 'grant', expiresAt: Date.now() + 300_000 })
  admitInteraction(runtime, { grantId: 'short-lease', expiresAt: Date.now() + 10_000 })
  expect(() => open('short-lease')).toThrow(expect.objectContaining({ code: 'DENIED' }))
  expect(() => open('grant', foreign.runtime)).toThrow(expect.objectContaining({ code: 'DENIED' }))
  expect(() => open('unrecorded')).toThrow(expect.objectContaining({ code: 'DENIED' }))
  const first = open()
  try {
    expect(runtime.get(session, page.pageId).mode).toBe('agent')
    expect(
      (await first.send({ type: 'control', pageId: other.pageId, pageEpoch: 0, mode: 'human' })).status,
    ).toBe('error')
    expect(
      (await first.send({ type: 'control', pageId: page.pageId, pageEpoch: 5, mode: 'human' })).code,
    ).toBe('STALE_INPUT')
    const result = (await first.send({ type: 'control', pageId: page.pageId, pageEpoch: 0, mode: 'human' }))
      .result
    const input = { type: 'text', text: '中文', pageEpoch: 0, controlEpoch: result.controlEpoch, seq: 0 }
    expect((await first.send({ type: 'input', pageId: page.pageId, input })).status).toBe('ok')
    const next = open()
    first.abort.abort()
    expect(runtime.get(session, page.pageId).mode).toBe('human')
    expect(
      (await next.send({ type: 'input', pageId: page.pageId, input: { ...input, seq: 1 } })).status,
    ).toBe('ok')
    expect(pages[0]!.keyboard.insertText).toHaveBeenCalledWith('中文')
    expect(
      (await next.send({ type: 'input', pageId: page.pageId, input: { ...input, seq: 2, pageEpoch: 99 } }))
        .code,
    ).toBe('STALE_INPUT')
    expect(
      (await next.send({ type: 'pause', pageId: page.pageId, controlEpoch: result.controlEpoch })).status,
    ).toBe('ok')
    expect(runtime.get(session, page.pageId).mode).toBe('agent')
    await expect(
      runtime.act(session, { action: 'key', pageId: page.pageId, pageEpoch: 0, key: 'Enter' }),
    ).rejects.toMatchObject({ code: 'STALE_TARGET' })
    Object.assign(pages[0]!, { screenshot: async () => new Uint8Array([1]) })
    await runtime.act(session, { action: 'screenshot', pageId: page.pageId })
    await runtime.act(session, { action: 'key', pageId: page.pageId, pageEpoch: 0, key: 'Enter' })
    expect(pages[0]!.keyboard.press).toHaveBeenCalledWith('Enter')
    next.abort.abort()
    expect(runtime.get(session, page.pageId).mode).toBe('agent')
    await runtime.closePage(session, page.pageId)
    expect(runtime.sessions.has(session.key)).toBe(false)
    expect(foreign.runtime.sessions.has('other')).toBe(true)
  } finally {
    first.abort.abort()
    await runtime.close()
    await foreign.runtime.close()
  }
})

it('coordinates native human input per page without a manual return and rejects stale observations', async () => {
  const { runtime, session, pages } = fixture()
  let now = 1000
  runtime.now = () => now
  const first = await runtime.act(session, { action: 'open', url: 'http://localhost/one' })
  const other = await runtime.act(session, { action: 'open', url: 'http://localhost/two' })
  const actor = { id: 'viewer' }
  const grant = await runtime.control(session, { pageId: first.pageId, mode: 'human' }, actor, {
    grantId: 'native',
    expiresAt: 100_000,
  })
  Object.assign(pages[0]!, { screenshot: async () => new Uint8Array([1]) })
  try {
    await runtime.humanInput(session, { ...grant, seq: 0, type: 'text', text: 'typing' }, actor)
    // A different page remains usable while the human is actively typing.
    await runtime.act(session, { action: 'key', pageId: other.pageId, pageEpoch: 0, key: 'Escape' })
    expect(pages[1]!.keyboard.press).toHaveBeenCalledWith('Escape')
    const abort = new AbortController()
    const waiting = runtime.act(
      session,
      { action: 'key', pageId: first.pageId, pageEpoch: 0, key: 'Enter' },
      abort.signal,
    )
    const cancelled = expect(waiting).rejects.toThrow()
    abort.abort()
    await cancelled
    now += 1000
    await expect(
      runtime.act(session, { action: 'key', pageId: first.pageId, pageEpoch: 0, key: 'Enter' }),
    ).rejects.toMatchObject({ code: 'STALE_TARGET' })
    const observed = await runtime.act(session, { action: 'screenshot', pageId: first.pageId })
    await runtime.act(session, { action: 'key', pageId: first.pageId, pageEpoch: 0, key: 'Enter' })
    expect(pages[0]!.keyboard.press).toHaveBeenCalledWith('Enter')
    // The human grant survives; only a gesture captured before the agent action is refused.
    await expect(
      runtime.humanInput(
        session,
        {
          ...grant,
          agentRevision: observed.agentRevision,
          seq: 1,
          type: 'click',
          x: 10,
          y: 10,
        },
        actor,
      ),
    ).rejects.toMatchObject({ code: 'STALE_INPUT' })
    const current = runtime.describe(runtime.get(session, first.pageId))
    await runtime.humanInput(
      session,
      {
        ...grant,
        agentRevision: current.agentRevision,
        seq: 2,
        type: 'text',
        text: 'continue',
      },
      actor,
    )
    expect(pages[0]!.keyboard.insertText).toHaveBeenLastCalledWith('continue')
  } finally {
    await runtime.close()
  }
})

function pageFixture(context: object) {
  const main = {}
  const page = Object.assign(new EventEmitter(), {
    url: (): string => 'http://127.0.0.1:5173/',
    isClosed: () => false,
    goto: vi.fn(async () => {}),
    context: () => context,
    mainFrame: () => main,
    close: vi.fn(async (): Promise<void> => {
      page.emit('close')
    }),
    keyboard: { insertText: vi.fn(async () => {}), press: vi.fn(async () => {}), up: vi.fn(async () => {}) },
    mouse: {
      move: vi.fn(async () => {}),
      down: vi.fn(async () => {}),
      click: vi.fn(async () => {}),
      up: vi.fn(async () => {}),
      wheel: vi.fn(async () => {}),
    },
  })
  return page
}

function fixture() {
  const cdp = Object.assign(new EventEmitter(), {
    send: vi.fn(async (_method: string, _params?: unknown): Promise<unknown> => undefined),
    detach: vi.fn(async () => {}),
  })
  const context = Object.assign(new EventEmitter(), {
    route: vi.fn(async () => {}),
    routeWebSocket: vi.fn(async () => {}),
    close: vi.fn(async () => {
      for (const page of pages) await page.close()
    }),
    newCDPSession: vi.fn(async () => cdp),
    newPage: vi.fn(async (): Promise<ReturnType<typeof pageFixture>> => {
      const page = pageFixture(context)
      pages.push(page)
      context.emit('page', page)
      return page
    }),
  })
  const pages: ReturnType<typeof pageFixture>[] = []
  const browser = Object.assign(new EventEmitter(), {
    newContext: vi.fn(async () => context),
    newBrowserCDPSession: vi.fn(async () =>
      Object.assign(new EventEmitter(), { send: vi.fn(async () => {}) }),
    ),
    close: vi.fn(async () => {}),
  })
  const store = new Map<string, unknown>([['browser.enabled', false]])
  const runtime = new BrowserRuntime({
    launch: async () => browser,
    store: {
      get: (key: string) => store.get(key),
      set: (key: string, value: unknown) => store.set(key, value),
    },
  })
  const session = { key: 'one', lane: 'main' }
  // This fixture has no native CDP targets. Page binding and request policy are
  // exercised against actual targets by browser-capabilities/runtime.e2e.
  // Screenshots are taken over CDP on the metrics session; browser-runtime.e2e exercises that.
  // These page fixtures stand in with page.screenshot, in the same per-page surface queue.
  runtime.screenshot = (
    item: { page: { screenshot: (options: object) => Promise<Buffer> } },
    options: object,
  ) => runtime.surface(item, () => item.page.screenshot(options))
  const startBrowser = runtime.browser.bind(runtime)
  runtime.browser = async () => {
    const started = await startBrowser()
    runtime.network.bind = async () => {}
    runtime.network.unbind = () => {}
    return started
  }
  return { runtime, browser, pages, cdp, context, session }
}

it('keeps a human drag exclusive and releases an in-flight mouse down before control changes', async () => {
  const { runtime, session, pages } = fixture()
  const opened = await runtime.act(session, { action: 'open', url: 'http://localhost/' })
  const item = runtime.get(session, opened.pageId),
    page = pages[0]!,
    actor = { id: 'viewer' }
  const grant = await runtime.control(session, { pageId: opened.pageId, mode: 'human' }, actor, {
    grantId: 'native',
    expiresAt: Date.now() + 30_000,
  })
  let finish!: () => void
  page.mouse.down.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve
      }),
  )
  page.mouse.up.mockClear()
  try {
    const down = runtime.humanInput(
      session,
      { ...grant, seq: 0, type: 'pointer', phase: 'down', gesture: 'drag', x: 20, y: 30 },
      actor,
    )
    await vi.waitFor(() => expect(page.mouse.down).toHaveBeenCalled())
    item.lastHumanInput = -Infinity
    item.observedHumanRevision = item.humanRevision
    const handover = runtime.control(session, { pageId: opened.pageId, mode: 'agent' }, actor)
    expect(page.mouse.up).not.toHaveBeenCalled()
    finish()
    await down
    await handover
    expect(page.mouse.up).toHaveBeenCalled()
    expect(item.gesture).toBeUndefined()
    expect(item.mode).toBe('agent')
    const next = await runtime.control(session, { pageId: opened.pageId, mode: 'human' }, actor)
    await runtime.humanInput(
      session,
      { ...next, seq: 0, type: 'pointer', phase: 'down', gesture: 'second', x: 20, y: 30 },
      actor,
    )
    await runtime.humanInput(
      session,
      { ...next, seq: 1, type: 'pointer', phase: 'cancel', gesture: 'second', pageEpoch: -1 },
      actor,
    )
    expect(item.gesture).toBeUndefined()
  } finally {
    await runtime.close()
  }
})

it.each(['rejected', 'cancelled', 'navigation', 'revoked-file', 'automatic'])(
  'does not dispatch an upload after %s',
  async (reason) => {
    const { runtime, session } = fixture()
    const opened = await runtime.act(session, { action: 'open', url: 'http://localhost/' })
    const item = runtime.get(session, opened.pageId),
      abort = new AbortController()
    const handle = {
      ownerFrame: async () => ({ url: () => 'https://upload.example/' }),
      evaluate: async () => true,
      dispose: async () => {},
      setInputFiles: vi.fn(async () => {}),
    }
    item.refs.set('file', handle)
    let readable = true
    const bytes = Buffer.from('confirmed bytes')
    const access = {
      root: process.cwd(),
      files: {
        stat: async () => {
          if (!readable) throw Object.assign(new Error('Permission revoked'), { code: 'E_FS_DENIED' })
          return { kind: 'file', size: bytes.length }
        },
        read: async () => bytes,
      },
      decisions: {
        request: async () => ({ id: 'upload-question' }),
        wait: async () => {
          if (reason === 'cancelled') abort.abort()
          if (reason === 'navigation') item.epoch++
          if (reason === 'revoked-file') readable = false
          return {
            status: 'resolved',
            snapshot: {
              result: {
                reason: 'answered',
                code: reason === 'automatic' ? 'full-access' : 'human',
                answeredBy: { id: 'user', role: 'user' },
                response: { option: reason === 'rejected' ? 'Cancel' : 'Upload this file' },
              },
            },
          }
        },
      },
    }
    try {
      await expect(
        runtime.act(
          session,
          {
            action: 'upload',
            pageId: opened.pageId,
            pageEpoch: opened.pageEpoch,
            ref: 'file',
            path: 'synthetic.txt',
          },
          abort.signal,
          access,
        ),
      ).rejects.toThrow()
      expect(handle.setInputFiles).not.toHaveBeenCalled()
      expect(bytes.toString()).toBe('confirmed bytes')
    } finally {
      await runtime.close()
    }
  },
)

it('retargets an owned view without another stream, ignores stale selections and releases hidden capture', async () => {
  const { runtime, session, cdp } = fixture()
  const first = await runtime.act(session, { action: 'open', url: 'http://localhost/one' })
  const second = await runtime.act(session, { action: 'open', url: 'http://localhost/two' })
  const otherSession = { key: 'other', lane: 'main' }
  const otherPage = await runtime.act(otherSession, { action: 'open', url: 'http://localhost/other' })
  const abort = new AbortController()
  const listeners = new Set<() => void>()
  const frames: Buffer[] = []
  const stream = {
    send(frame: Buffer) {
      frames.push(frame)
      return 'accepted'
    },
    onDisconnect(fn: () => void) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    close() {
      for (const fn of [...listeners]) fn()
    },
  }
  const context = { session, actor: { id: 'viewer', org: 'one' } }
  const input = { viewId: 'view', pageId: second.pageId, sequence: 2, viewport: { width: 540, height: 920 } }
  try {
    await showView(
      runtime,
      { viewId: 'view', pageId: first.pageId },
      {
        scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
        actor: context.actor,
        signal: abort.signal,
        stream,
      },
    )
    await expect(selectView(runtime, input, { ...context, actor: { id: 'other' } })).rejects.toMatchObject({
      code: 'DENIED',
    })
    await expect(
      selectView(runtime, input, { ...context, actor: { id: 'viewer', org: 'other' } }),
    ).rejects.toMatchObject({ code: 'DENIED' })
    await expect(
      selectView(runtime, { ...input, pageId: otherPage.pageId }, { ...context, session: otherSession }),
    ).rejects.toMatchObject({ code: 'DENIED' })
    // Session composition may import a separate copy while sharing the managed resource.
    await selectPinnedView(runtime, input, context)
    expect(runtime.describe(runtime.get(session, second.pageId))).toMatchObject({
      viewportWidth: 540,
      viewportHeight: 920,
      pageEpoch: 1,
      mode: 'agent',
    })
    for (const viewport of [
      { width: 0, height: 920 },
      { width: 540.5, height: 920 },
      { width: 2561, height: 920 },
      { width: 540, height: Infinity },
      { width: 540, height: 1601 },
      { width: 540, height: -1 },
      { width: '540', height: 920 },
      { width: 540, height: 920, extra: 1 },
      { width: 540 },
      null,
      [],
    ]) {
      await expect(
        selectView(runtime, { ...input, sequence: 10, viewport }, { ...context, actor: { id: 'foreign' } }),
      ).rejects.toMatchObject({ code: 'DENIED' })
      await expect(selectView(runtime, { ...input, sequence: 3, viewport }, context)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      })
    }
    await selectView(runtime, { ...input, pageId: first.pageId, sequence: 1 }, context)
    expect(runtime.get(session, first.pageId).capture).toBeUndefined()
    expect(runtime.get(session, first.pageId).viewers.size).toBe(0)
    const beforeStaleSurface = frames.length
    cdp.emit('Page.screencastFrame', {
      sessionId: 1,
      data: Buffer.from('old-surface').toString('base64'),
      metadata: { deviceWidth: 1280, deviceHeight: 800 },
    })
    expect(frames).toHaveLength(beforeStaleSurface)
    for (const header of [
      '89504e470d0a1a0a0000000d4948445200000a0000000640',
      'ffd8ffc000110806400a0003011100021101031100',
    ]) {
      cdp.emit('Page.screencastFrame', {
        sessionId: 1,
        data: Buffer.from(header, 'hex').toString('base64'),
        metadata: { deviceWidth: 540, deviceHeight: 920 },
      })
      expect(frames).toHaveLength(beforeStaleSurface)
    }
    cdp.emit('Page.screencastFrame', { sessionId: 1, data: Buffer.from('second-page').toString('base64') })
    expect(frames.length).toBeGreaterThan(0)
    for (const frame of frames) {
      const size = frame.readUInt32BE(0)
      expect(JSON.parse(frame.subarray(4, 4 + size).toString()).pageId).toBe(second.pageId)
    }
    // Rapid selections settle on the latest page and retain one capture only.
    await Promise.all([
      selectView(runtime, { ...input, pageId: first.pageId, sequence: 4 }, context),
      selectView(runtime, { ...input, sequence: 5, viewport: { width: 600, height: 1000 } }, context),
    ])
    expect(runtime.get(session, first.pageId).capture).toBeUndefined()
    expect(runtime.get(session, second.pageId).viewers.size).toBe(1)
    const resized = runtime.describe(runtime.get(session, second.pageId))
    expect(resized).toMatchObject({ viewportWidth: 600, viewportHeight: 1000, pageEpoch: 2 })
    await expect(
      runtime.act(session, { action: 'click', pageId: second.pageId, pageEpoch: 1, x: 100, y: 100 }),
    ).rejects.toMatchObject({ code: 'STALE_TARGET' })
    const actor = context.actor
    const control = await runtime.control(session, { pageId: second.pageId, mode: 'human' }, actor)
    await expect(
      runtime.humanInput(session, { ...control, seq: 0, type: 'click', x: 650, y: 100 }, actor),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      runtime.humanInput(session, { ...control, seq: 1, type: 'click', x: 550, y: 950 }, actor),
    ).resolves.toMatchObject({ viewportHeight: 1000 })
    abort.abort()
    await vi.waitFor(() => expect(runtime.get(session, second.pageId).capture).toBeUndefined())
    expect(listeners.size).toBe(0)
    expect(runtime.get(session, second.pageId).viewportView).toBeUndefined()
    await expect(selectView(runtime, { ...input, sequence: 6 }, context)).rejects.toMatchObject({
      code: 'DENIED',
    })
  } finally {
    abort.abort()
    await runtime.close()
  }
})

it('lets one view own page geometry and releases ownership without granting website input', async () => {
  const { runtime, session, pages } = fixture()
  const opened = await runtime.act(session, { action: 'open', url: 'http://localhost/' })
  const first = new AbortController(),
    second = new AbortController()
  const actor = { id: 'viewer' }
  const open = (viewId: string, abort: AbortController, viewport: object) =>
    showView(
      runtime,
      { viewId, pageId: opened.pageId, displayVersion: 2, viewport },
      {
        actor,
        scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
        signal: abort.signal,
        stream: { send() {}, close() {}, onDisconnect() {} },
      },
    )
  try {
    await open('primary', first, { width: 500, height: 900 })
    await open('secondary', second, { width: 900, height: 600 })
    expect(runtime.list(session)[0]).toMatchObject({ viewportWidth: 500, viewportHeight: 900, mode: 'agent' })
    const request = {
      viewId: 'secondary',
      pageId: opened.pageId,
      sequence: 1,
      viewport: { width: 900, height: 600 },
    }
    await expect(selectView(runtime, request, { actor, session })).resolves.toMatchObject({
      viewportWidth: 500,
      viewportHeight: 900,
    })
    first.abort()
    await expect(selectView(runtime, { ...request, sequence: 2 }, { actor, session })).resolves.toMatchObject(
      { viewportWidth: 900, viewportHeight: 600 },
    )
    // Only the agent screenshot is held; later display captures complete at once.
    let finish: ((bytes: Buffer) => void) | undefined
    Object.assign(pages[0]!, {
      screenshot: async () =>
        finish
          ? Buffer.from('display')
          : new Promise<Buffer>((resolve) => {
              finish = resolve
            }),
    })
    const screenshot = runtime.act(session, { action: 'screenshot', pageId: opened.pageId })
    const stale = expect(screenshot).rejects.toMatchObject({ code: 'STALE_TARGET' })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    // A screenshot restores the device metrics it started with, so the resize waits for it.
    let resized = false
    const resizing = selectView(
      runtime,
      { ...request, sequence: 3, viewport: { width: 1280, height: 800 } },
      { actor, session },
    ).then(() => {
      resized = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(resized).toBe(false)
    finish!(Buffer.from('old-layout'))
    await stale
    await resizing
    const page = runtime.list(session)[0]!
    expect(page).toMatchObject({ viewportWidth: 1280, viewportHeight: 800, mode: 'agent' })
    await expect(
      runtime.act(session, {
        action: 'click',
        pageId: opened.pageId,
        pageEpoch: page.pageEpoch,
        x: 100,
        y: 100,
      }),
    ).rejects.toMatchObject({ code: 'STALE_TARGET' })
  } finally {
    first.abort()
    second.abort()
    await runtime.close()
  }
})

it.each(['page', 'capture'] as const)(
  'cleans the owned view after %s resizing fails and refuses further unobserved input',
  async (phase) => {
    const { runtime, session, pages, cdp } = fixture()
    const opened = await runtime.act(session, { action: 'open', url: 'http://localhost/' })
    const abort = new AbortController(),
      listeners = new Set<() => void>()
    const context = { session, actor: { id: 'viewer' } }
    const stream = {
      send() {},
      close() {
        for (const close of [...listeners]) close()
      },
      onDisconnect(close: () => void) {
        listeners.add(close)
        return () => listeners.delete(close)
      },
    }
    try {
      await showView(
        runtime,
        { viewId: 'view', pageId: opened.pageId, displayVersion: 2 },
        {
          ...context,
          scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
          signal: abort.signal,
          stream,
        },
      )
      // The page's metrics session applies the size; the capture then restarts its screencast at it.
      const failing = phase === 'page' ? 'Emulation.setDeviceMetricsOverride' : 'Page.startScreencast'
      cdp.send.mockImplementation(async (method) => {
        if (method === failing) throw new Error('Resize unavailable')
      })
      await expect(
        selectView(
          runtime,
          { viewId: 'view', pageId: opened.pageId, sequence: 1, viewport: { width: 500, height: 900 } },
          context,
        ),
      ).rejects.toThrow('Resize unavailable')
      await vi.waitFor(() => expect(runtime.get(session, opened.pageId).capture).toBeUndefined())
      expect(runtime.views.has('view')).toBe(false)
      expect(runtime.get(session, opened.pageId).viewportView).toBeUndefined()
      expect(listeners.size).toBe(0)
      expect(cdp.detach).toHaveBeenCalled()
      const page = runtime.list(session)[0]!
      await expect(
        runtime.act(session, {
          action: 'key',
          pageId: opened.pageId,
          pageEpoch: page.pageEpoch,
          key: 'Enter',
        }),
      ).rejects.toMatchObject({ code: 'STALE_TARGET' })
      expect(pages[0]!.keyboard.press).not.toHaveBeenCalled()
    } finally {
      abort.abort()
      await runtime.close()
    }
  },
)

it.each(['x64', 'arm64'])('rejects macOS 12 before selecting the %s browser payload', (cpu) => {
  expect(() => browserHostKey('darwin', cpu, '21.6.0')).toThrow(
    expect.objectContaining({ code: 'UNSUPPORTED_MACOS' }),
  )
  expect(browserHostKey('darwin', cpu, '22.0.0')).toBe('darwin-' + cpu)
  expect(() => requireBrowserSandboxUser('linux', 0)).toThrow('unprivileged Linux user')
  expect(() => requireBrowserSandboxUser('linux', 1000)).not.toThrow()
  expect(browserHostKey('win32', 'x64', '10.0.26100')).toBe('win32-x64')
})

it('returns known open refusals as terminal results while preserving uncertain or operating-system failures', async () => {
  const { runtime, session } = fixture()
  const available = new Set<string>()
  const stop = watchBrowserTool(runtime, () => {
    available.add('browser')
    return () => available.delete('browser')
  })
  expect(available.size).toBe(0)
  const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>()
  main.apply({
    profileRuntime: { register: () => ({ get: async () => runtime }), streams: { register() {} } },
    services: {
      register: (service: {
        name: string
        handler: (input: unknown, context: unknown) => Promise<unknown>
      }) => handlers.set(service.name, service.handler),
    },
    hooks: { register() {} },
    tools: { register() {} },
  })
  runtime.protectedOrigins.add('http://localhost:4180')
  const open = handlers.get('browser.open')!
  const context = { session, signal: new AbortController().signal }
  await expect(runtime.act(session, { action: 'open' })).rejects.toMatchObject({ code: 'INVALID_URL' })
  await expect(runtime.act(session, { action: 'open', path: 'https://example.com/' })).rejects.toMatchObject({
    code: 'FILE_DENIED',
  })
  await expect(open({ url: 'http://localhost:4180/' }, context)).resolves.toEqual({
    status: 'refused',
    code: 'PROTECTED_TARGET',
  })
  expect(runtime.list(session)).toEqual([])
  const control = handlers.get('browser.control')!
  await expect(
    control(
      { pageId: 'closed-page', mode: 'human' },
      {
        ...context,
        actor: { id: 'synthetic' },
        controlGrant: { grantId: 'native-grant', expiresAt: Date.now() + 30_000 },
      },
    ),
  ).resolves.toEqual({ status: 'refused', code: 'PAGE_UNAVAILABLE' })
  vi.spyOn(runtime, 'launch').mockRejectedValueOnce(
    new Error(
      'browserType.launch: Target page, context or browser has been closed\nBrowser logs: <launching> /private/chrome',
    ),
  )
  await expect(open({ url: 'http://localhost:5173/' }, context)).resolves.toEqual({
    status: 'refused',
    code: 'LAUNCH_FAILED',
  })
  expect(runtime.status()).toMatchObject({
    state: 'failed',
    errorCode: 'LAUNCH_FAILED',
    error: expect.stringContaining('Check the Chromium runtime and sandbox configuration'),
  })
  expect(available.has('browser')).toBe(false)
  expect(runtime.status().error).not.toMatch(/browserType\.launch|Browser logs|\/private\/chrome/)
  expect(runtime.list(session)).toEqual([])
  await expect(open({ url: 'http://localhost:5173/' }, context)).resolves.toMatchObject({
    pageId: expect.any(String),
  })
  expect(runtime.status()).toMatchObject({ state: 'ready', errorCode: null, error: null })
  expect(available.has('browser')).toBe(true)
  stop()
  expect(available.size).toBe(0)
  for (const error of [
    failure('UNCERTAIN', 'Inspect before retrying'),
    Object.assign(new Error('Pipe closed'), { code: 'EPIPE' }),
    Object.assign(new Error('Untrusted refusal-shaped failure'), { code: 'PROTECTED_TARGET' }),
  ]) {
    vi.spyOn(runtime, 'act').mockRejectedValueOnce(error)
    await expect(open({ url: 'http://localhost:5173/' }, context)).rejects.toBe(error)
  }
  vi.restoreAllMocks()
})

it('describes a ready browser only to a request that offers it, and to a Host that cannot tell', async () => {
  const { runtime } = fixture()
  runtime.state = 'ready'
  type Note = { additionalContext?: string; refreshOnRequest?: boolean }
  const hooks = new Map<string, (payload: unknown, context: unknown) => Promise<Note>>()
  main.apply({
    profileRuntime: { register: () => ({ get: async () => runtime }), streams: { register() {} } },
    services: { register() {} },
    hooks: { register: (event: string, handler: never) => hooks.set(event, handler) },
    tools: { register() {} },
  })
  const note = (context: { offersTool?(name: string): boolean; unattended?: boolean }) =>
    hooks.get('context')!({}, context)
  const today = { additionalContext: browserInstructions(runtime.status()), refreshOnRequest: true }
  expect(today.additionalContext).toContain('Built-in browser is available')
  expect(await note({})).toEqual(today)
  for (const unattended of [false, true]) {
    expect(await note({ unattended, offersTool: (name) => name === 'browser' })).toEqual(today)
    expect(await note({ unattended, offersTool: () => false })).toEqual({ refreshOnRequest: true })
  }
  // The tool is withdrawn while the runtime is down, so those notes cannot depend on it being offered.
  runtime.enabled = false
  expect((await note({ offersTool: () => false })).additionalContext).toBe(
    browserInstructions({ enabled: false }),
  )
})

it('uses one exact Page for navigation, display frames and human input; rejects other sessions and replay', async () => {
  const { runtime, pages, cdp, context, session } = fixture()
  expect(runtime.status().enabled).toBe(true)
  runtime.state = 'preparing'
  await expect(runtime.act(session, { action: 'open', url: 'http://127.0.0.1:5173/' })).rejects.toMatchObject(
    { code: 'PREPARING' },
  )
  expect(runtime.status()).toMatchObject({ enabled: true, state: 'preparing', error: null })
  runtime.state = 'ready'
  const updates: { pages: { pageId: string }[] }[] = []
  const otherUpdates: { pages: { pageId: string }[] }[] = []
  const launch = vi.spyOn(runtime, 'launch')
  const watch = (sessionId: string, send: (value: { pages: { pageId: string }[] }) => void) =>
    showPages(
      runtime,
      {},
      {
        scope: { kind: 'session', sessionId, laneId: 'main' },
        origin: 'http://127.0.0.1:4180',
        signal: new AbortController().signal,
        stream: { send, close: vi.fn(), onDisconnect: vi.fn() },
      },
    )
  watch(session.key, (value) => updates.push(value))
  watch('other', (value) => otherUpdates.push(value))
  expect(updates).toEqual([expect.objectContaining({ pages: [] })])
  expect(launch).not.toHaveBeenCalled()
  for (const host of ['localhost', '127.0.0.1', '[::1]'])
    await expect(
      runtime.act(session, { action: 'open', url: `http://${host}:4180/admin/plugins` }),
    ).rejects.toMatchObject({ code: 'PROTECTED_TARGET' })
  const opened = await runtime.act(session, { action: 'open', url: 'http://127.0.0.1:5173/' })
  expect(updates.at(-1)!.pages[0]!.pageId).toBe(opened.pageId)
  expect(otherUpdates.every((value) => value.pages.length === 0)).toBe(true)
  const original = pages[0]!
  const sent: Uint8Array[] = []
  const stream = {
    send: (frame: Uint8Array) => {
      sent.push(frame)
      return 'accepted'
    },
    close: vi.fn(),
    onDisconnect: vi.fn(),
  }
  await showPage(
    runtime,
    { pageId: opened.pageId },
    {
      scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
      stream,
      signal: new AbortController().signal,
    },
  )
  expect(context.newCDPSession).toHaveBeenCalledWith(original)
  cdp.emit('Page.screencastFrame', { sessionId: 1, data: Buffer.from('same-page-pixels').toString('base64') })
  expect(sent).toHaveLength(1)
  const frame = Buffer.from(sent[0]!),
    size = frame.readUInt32BE()
  expect(JSON.parse(frame.subarray(4, size + 4).toString()).pageId).toBe(opened.pageId)
  expect(frame.subarray(size + 4).toString()).toBe('same-page-pixels')
  const otherTab = await runtime.act(session, { action: 'open', url: 'http://127.0.0.1:5173/second' })
  let listed = runtime.list(session)
  expect(listed.find((page: { pageId: string }) => page.pageId === otherTab.pageId).activity).toBeGreaterThan(
    listed[0].activity,
  )
  await runtime.act(session, { action: 'key', pageId: opened.pageId, pageEpoch: 0, key: 'Escape' })
  listed = runtime.list(session)
  expect(listed[0].activity).toBeGreaterThan(listed[1].activity)
  expect(() => runtime.get({ key: 'other', lane: 'main' }, opened.pageId)).toThrow()
  const actor = { id: 'local-user' }
  const control = await runtime.control(session, { pageId: opened.pageId, mode: 'human' }, actor)
  let disconnectInput: (() => void) | undefined
  const inputStream = {
    send: vi.fn(),
    onFrame: vi.fn(),
    onDisconnect(fn: () => void) {
      disconnectInput = fn
    },
    close: vi.fn(() => disconnectInput?.()),
  }
  runtime.get(session, opened.pageId).control.nativeId = 'admitted-control'
  acceptInput(
    runtime,
    { pageId: opened.pageId, mode: 'human' },
    {
      scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
      actor,
      control: { grantId: 'admitted-control' },
      stream: inputStream,
      signal: new AbortController().signal,
    },
  )
  const input = { ...control, seq: 1, type: 'text', text: '同一个页面' }
  await runtime.humanInput(session, input, actor)
  expect(original.keyboard.insertText).toHaveBeenCalledWith('同一个页面')
  for (let i = 0; i < 20; i++)
    original.emit('console', { type: () => 'error', text: () => '\0'.repeat(2000) })
  const errors = await runtime.act(session, { action: 'events', pageId: opened.pageId })
  expect(Buffer.byteLength(JSON.stringify(errors))).toBeLessThanOrEqual(65536)
  await expect(runtime.humanInput(session, input, actor)).rejects.toMatchObject({ code: 'STALE_INPUT' })
  runtime.now = () => Date.now() + 1000
  await expect(
    runtime.act(session, { action: 'key', pageId: opened.pageId, pageEpoch: 0, key: 'Enter' }),
  ).rejects.toMatchObject({ code: 'STALE_TARGET' })
  const beforeNavigation = sent.length
  original.emit('framenavigated', original.mainFrame())
  expect(sent).toHaveLength(beforeNavigation)
  await expect(runtime.humanInput(session, { ...input, seq: 2 }, actor)).rejects.toMatchObject({
    code: 'STALE_INPUT',
  })
  await runtime.close()
  expect(stream.close).toHaveBeenCalled()
  expect(inputStream.close).toHaveBeenCalled()
  await expect(runtime.humanInput(session, { ...input, seq: 2 }, actor)).rejects.toMatchObject({
    code: 'DISABLED',
  })
  expect(runtime.sessions.size).toBe(0)
})

it('revokes queued operations before shutdown and rejects old navigation epochs', async () => {
  const { runtime, pages, session } = fixture()
  const opened = await runtime.act(session, { action: 'open', url: 'http://127.0.0.1:5173/' })
  await expect(
    runtime.act(session, { action: 'key', pageId: opened.pageId, pageEpoch: 9, key: 'Enter' }),
  ).rejects.toMatchObject({ code: 'STALE_TARGET' })
  let release!: () => void
  const item = runtime.get(session, opened.pageId)
  item.queue = new Promise<void>((resolve) => {
    release = resolve
  })
  const pending = runtime.act(session, { action: 'key', pageId: opened.pageId, pageEpoch: 0, key: 'Enter' })
  const assertion = expect(pending).rejects.toMatchObject({ code: 'DISABLED' })
  await runtime.close()
  release()
  await assertion
  expect(pages[0]!.keyboard.press).not.toHaveBeenCalled()
})

it('rechecks queued human input and handovers after navigation, newer control requests and session closure', async () => {
  const { runtime, pages, session } = fixture()
  const opened = await runtime.act(session, { action: 'open', url: 'http://127.0.0.1:5173/' })
  const item = runtime.get(session, opened.pageId)
  const actor = { id: 'local-user' }
  const block = () => {
    let release!: () => void
    item.queue = new Promise<void>((resolve) => {
      release = resolve
    })
    return () => release()
  }
  const control = await runtime.control(session, { pageId: opened.pageId, mode: 'human' }, actor)
  let release = block()
  const input = runtime.humanInput(session, { ...control, seq: 0, type: 'click', x: 20, y: 30 }, actor)
  const stale = expect(input).rejects.toMatchObject({ code: 'STALE_INPUT' })
  pages[0]!.emit('framenavigated', pages[0]!.mainFrame())
  release()
  await stale
  expect(pages[0]!.mouse.click).not.toHaveBeenCalled()

  release = block()
  const first = runtime.control(session, { pageId: opened.pageId, mode: 'human' }, actor)
  const superseded = expect(first).rejects.toMatchObject({ code: 'CONTROL_CHANGED' })
  const latest = runtime.control(session, { pageId: opened.pageId, mode: 'agent' }, actor)
  release()
  await superseded
  expect(await latest).toMatchObject({ mode: 'agent' })

  release = block()
  const abort = new AbortController()
  const cancelled = runtime.control(
    session,
    { pageId: opened.pageId, mode: 'human' },
    actor,
    undefined,
    abort.signal,
  )
  const aborted = expect(cancelled).rejects.toThrow('aborted')
  abort.abort()
  release()
  await aborted
  expect(item.control).toBeUndefined()

  release = block()
  const closing = runtime.control(session, { pageId: opened.pageId, mode: 'human' }, actor)
  const revoked = expect(closing).rejects.toMatchObject({ code: 'PAGE_UNAVAILABLE' })
  await runtime.closeSession(session.key)
  release()
  await revoked
  expect(item.control).toBeUndefined()
  expect(runtime.list(session)).toEqual([])
})

it('keeps tab capacity and session closure effective while new pages are being created', async () => {
  const { runtime, context, pages, session } = fixture()
  await runtime.session(session)
  const create = context.newPage.getMockImplementation()!
  let release!: () => void,
    started!: () => void,
    count = 0
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const entered = new Promise<void>((resolve) => {
    started = resolve
  })
  context.newPage.mockImplementation(async () => {
    if (++count === 3) started()
    await gate
    return create()
  })
  const requests = Array.from({ length: 4 }, () =>
    runtime.act(session, { action: 'open', url: 'http://127.0.0.1:5173/' }),
  )
  const results = Promise.allSettled(requests)
  await entered
  release()
  const settled = await results
  expect(settled.filter((result) => result.status === 'fulfilled')).toHaveLength(3)
  expect(settled.filter((result) => result.status === 'rejected')).toMatchObject([
    { reason: { code: 'CAPACITY' } },
  ])
  expect(runtime.list(session)).toHaveLength(3)

  await runtime.closeSession(session.key)
  await runtime.session(session)
  const closingGate = new Promise<void>((resolve) => {
    release = resolve
  })
  const creating = new Promise<void>((resolve) => {
    started = resolve
  })
  context.newPage.mockImplementation(async () => {
    started()
    await closingGate
    return create()
  })
  const opening = runtime.act(session, { action: 'open', url: 'http://127.0.0.1:5173/' })
  const closed = expect(opening).rejects.toMatchObject({ code: 'CLOSED' })
  await creating
  await runtime.closeSession(session.key)
  release()
  await closed
  expect(runtime.list(session)).toEqual([])
  expect(pages.at(-1)!.close).toHaveBeenCalled()
  // Closing the last tab frees its conversation's slot, without evicting a live conversation.
  for (const cancelled of [false, true]) {
    const fresh = fixture()
    fresh.browser.newContext.mockImplementation(async () => fixture().context)
    try {
      for (const key of ['first', 'second', 'third']) {
        const identity = { key, lane: 'main' }
        const page = await fresh.runtime.act(identity, { action: 'open', url: 'http://localhost/' })
        const abort = new AbortController()
        if (cancelled) fresh.runtime.get(identity, page.pageId).page.once('close', () => abort.abort())
        const closing = fresh.runtime.act(
          identity,
          { action: 'close', pageId: page.pageId, pageEpoch: page.pageEpoch },
          abort.signal,
        )
        if (cancelled) await expect(closing).rejects.toMatchObject({ code: 'UNCERTAIN' })
        else await closing
        expect(fresh.runtime.list(identity)).toEqual([])
      }
    } finally {
      await fresh.runtime.close()
    }
  }
})

it('displays the final frame of a burst and cancels delayed frames when the viewer leaves', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const { runtime, cdp, session, pages } = fixture()
  const abort = new AbortController()
  try {
    const opened = await runtime.act(session, { action: 'open', url: 'http://127.0.0.1:5173/' })
    const frames: Uint8Array[] = []
    await showPage(
      runtime,
      { pageId: opened.pageId, displayVersion: 2 },
      {
        scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
        signal: abort.signal,
        stream: { send: (frame: Uint8Array) => frames.push(frame), close: vi.fn(), onDisconnect: vi.fn() },
      },
    )
    const sampling = cdp.send.mock.calls.find(([method]) => method === 'Page.startScreencast')?.[1] as
      | { everyNthFrame?: number }
      | undefined
    let paints = 0
    const emit = (data: string) => {
      // Model CDP's sampling: the last paint of a static page has no successor.
      if (++paints % (sampling?.everyNthFrame ?? 1) === 0)
        cdp.emit('Page.screencastFrame', { sessionId: 1, data: Buffer.from(data).toString('base64') })
    }
    emit('first')
    emit('middle')
    emit('final')
    expect(frames).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(100)
    const latest = Buffer.from(frames.at(-1)!)
    expect(latest.subarray(latest.readUInt32BE() + 4).toString()).toBe('final')
    expect(JSON.parse(latest.subarray(4, latest.readUInt32BE() + 4).toString()).frameMime).toBe('image/png')
    // A full-density lossless frame must not be replaced by a redundant idle
    // surface capture. Missing/complex frames below still exercise the fallback.
    const lossless = Buffer.alloc(24)
    lossless.writeUInt32BE(0x89504e47, 0)
    lossless.writeUInt32BE(0x0d0a1a0a, 4)
    lossless.writeUInt32BE(2560, 16)
    lossless.writeUInt32BE(1600, 20)
    cdp.emit('Page.screencastFrame', { sessionId: 1, data: lossless.toString('base64') })
    await vi.advanceTimersByTimeAsync(500)
    const retained = Buffer.from(frames.at(-1)!)
    expect(retained.subarray(retained.readUInt32BE() + 4)).toEqual(lossless)
    let firstCapture = true
    Object.assign(pages[0]!, {
      screenshot: async (options: { type: string }) => {
        if (firstCapture) {
          firstCapture = false
          throw new Error('Transient frame unavailable')
        }
        cdp.emit('Page.screencastFrame', {
          sessionId: 1,
          data: Buffer.from('screenshot-repaint').toString('base64'),
        })
        return options.type === 'png' ? Buffer.alloc(1_000_001) : Buffer.from('sharp-jpeg-fallback')
      },
    })
    emit('before-sharpening')
    await vi.advanceTimersByTimeAsync(900)
    const sharp = Buffer.from(frames.at(-1)!)
    const headerSize = sharp.readUInt32BE()
    expect(JSON.parse(sharp.subarray(4, headerSize + 4).toString()).frameMime).toBe('image/jpeg')
    expect(sharp.subarray(headerSize + 4).toString()).toBe('sharp-jpeg-fallback')
    const observedRevision = JSON.parse(sharp.subarray(4, headerSize + 4).toString()).agentRevision
    runtime.get(session, opened.pageId).agentRevision++
    runtime.notify()
    const cached = Buffer.from(frames.at(-1)!)
    expect(JSON.parse(cached.subarray(4, cached.readUInt32BE() + 4).toString()).agentRevision).toBe(
      observedRevision,
    )

    // A screenshot's temporary raster and exact restoration must retain the
    // sharp image; a real asynchronous scene change still publishes normally.
    emit('temporary-screenshot-raster')
    await vi.advanceTimersByTimeAsync(10)
    emit('screenshot-repaint')
    await vi.advanceTimersByTimeAsync(70)
    expect(Buffer.from(frames.at(-1)!)).toEqual(cached)
    emit('asynchronous-scene-change')
    await vi.advanceTimersByTimeAsync(70)
    const changed = Buffer.from(frames.at(-1)!)
    expect(changed.subarray(changed.readUInt32BE() + 4).toString()).toBe('asynchronous-scene-change')

    cdp.emit('Page.screencastFrame', { sessionId: 1, data: Buffer.alloc(1_000_001).toString('base64') })
    await vi.advanceTimersByTimeAsync(0)
    expect(cdp.send).toHaveBeenCalledWith(
      'Page.startScreencast',
      expect.objectContaining({ format: 'jpeg', maxWidth: 2560, maxHeight: 1600, quality: 90 }),
    )
    Object.assign(pages[0]!, { screenshot: async () => Buffer.from('lossless-text-again') })
    emit('text-after-photo')
    await vi.advanceTimersByTimeAsync(300)
    emit('lossless-scroll')
    await vi.advanceTimersByTimeAsync(70)
    const recovered = Buffer.from(frames.at(-1)!)
    expect(JSON.parse(recovered.subarray(4, recovered.readUInt32BE() + 4).toString()).frameMime).toBe(
      'image/png',
    )
    // Sustained complex motion adjusts compression within a quality floor,
    // retaining the full device raster; stopping still restores lossless text.
    Object.assign(pages[0]!, { screenshot: async () => Buffer.alloc(350_000) })
    for (let index = 0; index < 150; index++) {
      const image = Buffer.alloc(350_000, index)
      cdp.emit('Page.screencastFrame', { sessionId: 1, data: image.toString('base64') })
      await vi.advanceTimersByTimeAsync(16)
    }
    for (let index = 0; index < 60; index++) {
      cdp.emit('Page.screencastFrame', { sessionId: 1, data: Buffer.alloc(60_000, index).toString('base64') })
      await vi.advanceTimersByTimeAsync(16)
    }
    const moving = cdp.send.mock.calls.filter(([method]) => method === 'Page.startScreencast').at(-1)?.[1]
    expect(moving).toMatchObject({ format: 'jpeg', maxWidth: 2560, maxHeight: 1600 })
    expect((moving as { quality: number }).quality).toBeGreaterThanOrEqual(70)
    expect((moving as { quality: number }).quality).toBe(70)
    Object.assign(pages[0]!, { screenshot: async () => Buffer.from('lossless-text-again') })
    emit('motion-ended')
    await vi.advanceTimersByTimeAsync(500)
    const idle = Buffer.from(frames.at(-1)!)
    expect(JSON.parse(idle.subarray(4, idle.readUInt32BE() + 4).toString()).frameMime).toBe('image/png')
    emit('after-close')
    const count = frames.length
    abort.abort()
    await vi.advanceTimersByTimeAsync(100)
    expect(frames).toHaveLength(count)
  } finally {
    abort.abort()
    vi.useRealTimers()
  }
})

it('waits for the first screencast frame before a surface capture', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const { runtime, cdp, session, pages } = fixture()
  const abort = new AbortController()
  try {
    const opened = await runtime.act(session, { action: 'open', url: 'http://127.0.0.1:5173/' })
    const screenshot = vi.fn(async () => Buffer.from('surface'))
    Object.assign(pages[0]!, { screenshot })
    const frames: Buffer[] = []
    await showPage(
      runtime,
      { pageId: opened.pageId, displayVersion: 2 },
      {
        scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
        signal: abort.signal,
        stream: {
          send: (frame: Uint8Array) => frames.push(Buffer.from(frame)),
          close: vi.fn(),
          onDisconnect: vi.fn(),
        },
      },
    )
    const lossless = Buffer.alloc(64)
    lossless.writeUInt32BE(0x89504e47, 0)
    lossless.writeUInt32BE(0x0d0a1a0a, 4)
    lossless.writeUInt32BE(2560, 16)
    lossless.writeUInt32BE(1600, 20)
    // A slow first frame is shown as it arrives; no capture competes with it.
    await vi.advanceTimersByTimeAsync(900)
    expect(screenshot).not.toHaveBeenCalled()
    cdp.emit('Page.screencastFrame', { sessionId: 1, data: lossless.toString('base64') })
    await vi.advanceTimersByTimeAsync(2000)
    expect(screenshot).not.toHaveBeenCalled()
    const shown = frames.at(-1)!
    expect(shown.subarray(shown.readUInt32BE() + 4)).toEqual(lossless)

    // A screencast restarted for new geometry that delivers no frame still gets a capture.
    const item = runtime.get(session, opened.pageId)
    item.epoch++
    await item.capture.resume()
    await vi.advanceTimersByTimeAsync(990)
    expect(screenshot).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(20)
    expect(screenshot).toHaveBeenCalledTimes(1)
  } finally {
    abort.abort()
    vi.useRealTimers()
  }
})

it('waits for input to paint through the screencast before a surface capture', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const { runtime, cdp, session, pages } = fixture()
  runtime.now = () => performance.now()
  const abort = new AbortController()
  try {
    const opened = await runtime.act(session, { action: 'open', url: 'http://127.0.0.1:5173/' })
    await showPage(
      runtime,
      { pageId: opened.pageId, displayVersion: 2 },
      {
        scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
        signal: abort.signal,
        stream: { send: vi.fn(), close: vi.fn(), onDisconnect: vi.fn() },
      },
    )
    const screenshot = vi.fn(async () => Buffer.from('surface'))
    Object.assign(pages[0]!, { screenshot })
    const lossless = (fill: number) => {
      const image = Buffer.alloc(64, fill)
      image.writeUInt32BE(0x89504e47, 0)
      image.writeUInt32BE(0x0d0a1a0a, 4)
      image.writeUInt32BE(2560, 16)
      image.writeUInt32BE(1600, 20)
      cdp.emit('Page.screencastFrame', { sessionId: 1, data: image.toString('base64') })
    }
    const input = () => {
      const item = runtime.get(session, opened.pageId)
      item.inputVersion++
      item.lastInputAt = runtime.now()
    }
    lossless(1)
    await vi.advanceTimersByTimeAsync(500)
    expect(screenshot).not.toHaveBeenCalled()

    // A paint just before input leaves its settle timer running. The input's own
    // frame is late, so a surface capture would only delay it.
    lossless(2)
    await vi.advanceTimersByTimeAsync(10)
    input()
    await vi.advanceTimersByTimeAsync(400)
    expect(screenshot).not.toHaveBeenCalled()
    lossless(3)
    await vi.advanceTimersByTimeAsync(700)
    expect(screenshot).not.toHaveBeenCalled()

    // Input that never paints still gets the capture.
    lossless(4)
    await vi.advanceTimersByTimeAsync(10)
    input()
    await vi.advanceTimersByTimeAsync(580)
    expect(screenshot).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(30)
    expect(screenshot).toHaveBeenCalledTimes(1)
  } finally {
    abort.abort()
    vi.useRealTimers()
  }
})

it.each([
  { name: 'succeeds after transient surface failures', failures: 3, error: 'Unable to capture screenshot' },
  { name: 'fails once the attempts are spent', failures: 4, error: 'Unable to capture screenshot' },
  { name: 'fails at once on another error', failures: 1, error: 'Target closed' },
])('retries only an unavailable surface for the agent screenshot: $name', async ({ failures, error }) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { runtime, cdp, session } = fixture()
  // The fixture stands in for CDP captures; this test drives the real one over the fake session.
  runtime.screenshot = BrowserRuntime.prototype.screenshot
  try {
    const opened = await runtime.act(session, { action: 'open', url: 'http://127.0.0.1:5173/' })
    let attempts = 0
    cdp.send.mockImplementation(async (method: string) => {
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 0, pageY: 0, scale: 1 } }
      if (method !== 'Page.captureScreenshot') return undefined
      if (++attempts <= failures) throw new Error(`Protocol error (Page.captureScreenshot): ${error}`)
      return { data: Buffer.from('pixels').toString('base64') }
    })
    const screenshot = runtime.act(session, { action: 'screenshot', pageId: opened.pageId })
    const settled = screenshot.then(
      (value: { bytes: Buffer }) => ({ value }),
      (reason: Error & { code?: string }) => ({ reason }),
    )
    await vi.advanceTimersByTimeAsync(5_000)
    const result = await settled
    if (failures === 3) {
      expect(attempts).toBe(4)
      expect(Buffer.from(result.value!.bytes).toString()).toBe('pixels')
    } else {
      expect(attempts).toBe(failures)
      // Engine failures keep their own message and are not turned into refusals.
      expect(result.reason!.message).toContain(error)
      expect(result.reason!.code).toBeUndefined()
      expect(runtime.isRefusal(result.reason)).toBe(false)
    }
  } finally {
    vi.useRealTimers()
    await runtime.close()
  }
})

it('preserves main-document sound when a child frame changes and releases its listeners', async () => {
  const { runtime, session, pages } = fixture()
  const opened = await runtime.act(session, { action: 'open', url: 'http://localhost/' })
  const page = pages[0]!
  let publish!: (source: object, value: object) => void
  let audioEpoch = -1
  Object.assign(page, {
    exposeBinding: async (_name: string, callback: typeof publish) => {
      publish = callback
    },
    evaluate: async (_fn: unknown, input: { enabled: boolean; epoch: number }) => {
      if (input.enabled) audioEpoch = input.epoch
    },
  })
  const frames: Buffer[] = [],
    abort = new AbortController()
  const listeners = ['framenavigated', 'framedetached'].map((name) => page.listenerCount(name))
  try {
    await showPage(
      runtime,
      { pageId: opened.pageId, displayVersion: 2 },
      {
        scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
        signal: abort.signal,
        stream: {
          send(value: Uint8Array) {
            frames.push(Buffer.from(value))
          },
          close() {},
          onDisconnect() {},
        },
      },
    )
    for (const name of ['framenavigated', 'framedetached']) {
      page.emit(name, { url: () => 'http://localhost/child' })
      await Promise.resolve()
      const before = frames.length
      publish(
        { frame: page.mainFrame() },
        { epoch: audioEpoch, rate: 8000, data: Buffer.from([1, 2, 3, 4]).toString('base64') },
      )
      expect(frames.length).toBe(before + 1)
      const packet = frames.at(-1)!
      expect(JSON.parse(packet.subarray(4, 4 + packet.readUInt32BE()).toString())).toMatchObject({
        media: 'audio',
        pageEpoch: audioEpoch,
      })
    }
    abort.abort()
    await vi.waitFor(() =>
      expect(['framenavigated', 'framedetached'].map((name) => page.listenerCount(name))).toEqual(listeners),
    )
  } finally {
    abort.abort()
    await runtime.close()
  }
})

it.each([
  { unavailable: false, retune: false },
  { unavailable: true, retune: false },
  { unavailable: false, retune: true },
  { unavailable: true, retune: true },
])(
  'releases capture after display fails (page unavailable: $unavailable, retune: $retune)',
  async ({ unavailable, retune }) => {
    const { runtime, cdp, session, pages } = fixture()
    const opened = await runtime.act(session, { action: 'open', url: 'http://localhost/' })
    let audioEnabled = false,
      failCapture = !retune,
      attached = true
    const page = pages[0]!
    const listeners = page.listenerCount('domcontentloaded')
    Object.assign(page, {
      exposeBinding: async () => {},
      evaluate: async (_fn: unknown, input: { enabled: boolean }) => {
        audioEnabled = input.enabled
        if (!input.enabled && unavailable) throw new Error('Page context unavailable')
      },
    })
    cdp.send.mockImplementation(async (method) => {
      if (method === 'Page.startScreencast' && failCapture) throw new Error('Display unavailable')
    })
    cdp.detach.mockImplementation(async () => {
      attached = false
    })
    const abort = new AbortController()
    let disconnected: (() => void) | undefined
    try {
      const displaying = showPage(
        runtime,
        { pageId: opened.pageId, displayVersion: 2 },
        {
          scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
          signal: abort.signal,
          stream: {
            send() {},
            close() {
              disconnected?.()
            },
            onDisconnect(close: () => void) {
              disconnected = close
            },
          },
        },
      )
      if (retune) {
        await displaying
        failCapture = true
        cdp.emit('Page.screencastFrame', { sessionId: 1, data: Buffer.alloc(250_001).toString('base64') })
        await vi.waitFor(() => expect(attached).toBe(false))
      } else await expect(displaying).rejects.toThrow('Display unavailable')
      expect(audioEnabled).toBe(false)
      expect(attached).toBe(false)
      expect(page.listenerCount('domcontentloaded')).toBe(listeners)
      expect(cdp.listenerCount('Page.screencastFrame')).toBe(0)
      expect(runtime.get(session, opened.pageId).viewers.size).toBe(0)
      page.emit('domcontentloaded')
      await Promise.resolve()
      expect(audioEnabled).toBe(false)
    } finally {
      abort.abort()
      await runtime.close()
    }
  },
)

it('keeps long addresses intact and retries the latest static pixels after backpressure', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const { runtime, pages, cdp, session } = fixture()
  const abort = new AbortController()
  try {
    const opened = await runtime.act(session, { action: 'open', url: 'http://localhost/' })
    const url = 'http://localhost/' + 'x'.repeat(6000)
    pages[0]!.url = () => url
    const notifications: unknown[] = []
    const received: Uint8Array[] = []
    showPages(
      runtime,
      {},
      {
        scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
        signal: abort.signal,
        stream: { send: (value: unknown) => notifications.push(value), close() {}, onDisconnect() {} },
      },
    )
    expect(notifications).toEqual([expect.objectContaining({ changed: true })])
    expect(runtime.list(session)[0].url).toBe(url)
    let overloaded = true
    await showPage(
      runtime,
      { pageId: opened.pageId },
      {
        scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
        signal: abort.signal,
        stream: {
          send(frame: Uint8Array) {
            if (overloaded) {
              overloaded = false
              return 'dropped'
            }
            received.push(frame)
            return 'accepted'
          },
          close() {},
          onDisconnect() {},
        },
      },
    )
    cdp.emit('Page.screencastFrame', { sessionId: 1, data: Buffer.from('static-pixels').toString('base64') })
    expect(received).toEqual([])
    await vi.advanceTimersByTimeAsync(100)
    const frame = Buffer.from(received[0]!)
    const size = frame.readUInt32BE()
    expect(size).toBeLessThan(4096)
    expect(frame.subarray(size + 4).toString()).toBe('static-pixels')
    abort.abort()
    await vi.advanceTimersByTimeAsync(1000)
    expect(received).toHaveLength(1)
  } finally {
    abort.abort()
    vi.useRealTimers()
  }
})

it('does not publish an idle image captured before newer input', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const { runtime, cdp, session } = fixture()
  const abort = new AbortController()
  let release!: (value: Buffer) => void
  const screenshot = new Promise<Buffer>((resolve) => {
    release = resolve
  })
  cdp.send.mockImplementation(async (method) =>
    method === 'Page.getLayoutMetrics' ? { visualViewport: { pageX: 0, pageY: 0, scale: 1 } } : undefined,
  )
  try {
    const opened = await runtime.act(session, { action: 'open', url: 'http://localhost/' })
    const page = runtime.get(session, opened.pageId).page
    Object.assign(page, { screenshot: async () => screenshot })
    const received: Uint8Array[] = []
    await showPage(
      runtime,
      { pageId: opened.pageId },
      {
        scope: { kind: 'session', sessionId: session.key, laneId: 'main' },
        signal: abort.signal,
        stream: { send: (frame: Uint8Array) => received.push(frame), close() {}, onDisconnect() {} },
      },
    )
    await vi.advanceTimersByTimeAsync(0)
    cdp.emit('Page.screencastFrame', { sessionId: 1, data: Buffer.from('before-input').toString('base64') })
    const actor = { id: 'synthetic' }
    const control = await runtime.control(session, { pageId: opened.pageId, mode: 'human' }, actor)
    await runtime.humanInput(session, { ...control, seq: 0, type: 'scroll', x: 0, y: 100 }, actor)
    release(Buffer.from('stale-idle-image'))
    await vi.advanceTimersByTimeAsync(0)
    const pixels = received.map((bytes) => {
      const frame = Buffer.from(bytes)
      return frame.subarray(frame.readUInt32BE() + 4).toString()
    })
    expect(pixels).not.toContain('stale-idle-image')
    // Drain the prior paint's idle timer before restoring history without a new paint.
    await vi.advanceTimersByTimeAsync(300)
    cdp.send.mockImplementation(async (method) =>
      method === 'Page.getLayoutMetrics' ? { visualViewport: { pageX: 0, pageY: 0, scale: 1 } } : undefined,
    )
    Object.assign(page, { screenshot: async () => Buffer.from('restored-history-pixels') })
    page.emit('framenavigated', page.mainFrame())
    await vi.advanceTimersByTimeAsync(0)
    const restored = Buffer.from(received.at(-1)!)
    const restoredSize = restored.readUInt32BE()
    const restoredMeta = JSON.parse(restored.subarray(4, restoredSize + 4).toString())
    expect(restoredMeta.pageEpoch).toBe(1)
    expect(restored.subarray(restoredSize + 4).toString()).toBe('restored-history-pixels')
    await expect(
      runtime.humanInput(
        session,
        { ...control, seq: 1, pageEpoch: restoredMeta.pageEpoch, type: 'key', key: 'Enter' },
        actor,
      ),
    ).resolves.toMatchObject({ pageEpoch: 1 })
  } finally {
    abort.abort()
    vi.useRealTimers()
  }
})

it('stops further input when a dispatched operation fails with an operating-system error code', async () => {
  const { runtime, pages, session } = fixture()
  const opened = await runtime.act(session, { action: 'open', url: 'http://127.0.0.1:5173/' })
  pages[0]!.keyboard.press.mockRejectedValueOnce(
    Object.assign(new Error('Browser pipe closed'), { code: 'EPIPE' }),
  )
  const input = { action: 'key', pageId: opened.pageId, pageEpoch: 0, key: 'Enter' }
  await expect(runtime.act(session, input)).rejects.toMatchObject({ code: 'EPIPE' })
  expect(runtime.list(session)[0]).toMatchObject({ uncertain: true })
  await expect(runtime.act(session, input)).rejects.toMatchObject({ code: 'UNCERTAIN' })
})

it('bounds structured observations, preserves search context and refuses cancelled or replaced snapshots', async () => {
  const { runtime, session, pages } = fixture()
  const opened = await runtime.act(session, { action: 'open', url: 'http://localhost/' })
  const item = runtime.get(session, opened.pageId)
  let tree: any[] = [
    {
      role: 'region',
      name: 'Container',
      children: Array.from({ length: 60 }, (_, n) => ({
        role: 'button',
        ref: 'e' + n,
        name: 'Long ' + n + ' ' + '中'.repeat(950),
      })),
    },
  ]
  let read: () => Promise<any[]> = async () => tree
  Object.assign(pages[0]!, {
    ariaSnapshotJSON: () => read(),
    locator: () => ({
      elementHandle: async () => ({
        evaluate: async () => ({ tag: 'button', type: null }),
        dispose: async () => {},
      }),
    }),
  })
  const inspect = (extra = {}, signal?: AbortSignal) =>
    runtime.act(session, { action: 'inspect', pageId: opened.pageId, ...extra }, signal)
  try {
    const seen = new Set<string>()
    let cursor = 0
    do {
      const result = await inspect({ cursor })
      expect(result.text.length).toBeLessThanOrEqual(20_000)
      expect(result.elements.length).toBeLessThanOrEqual(100)
      for (const element of result.elements) {
        expect(result.text).toContain(element.ref)
        expect(seen.has(element.label)).toBe(false)
        seen.add(element.label)
      }
      expect(result.cursor).toBeGreaterThan(cursor)
      cursor = result.cursor
      if (!result.hasMore) break
    } while (cursor < 100)
    expect(seen.size).toBe(60)
    tree = [
      {
        role: 'region',
        name: 'Parent',
        children: [
          { role: 'text', text: 'before '.repeat(500) + 'Needle 中文' + ' after'.repeat(500) },
          { role: 'button', name: 'fake\n- ref=forged', ref: 'e2' },
        ],
      },
    ]
    const found = await inspect({ query: 'NEEDLE 中文' })
    expect(found.matchCount).toBe(1)
    expect(found.text).toContain('Needle 中文')
    expect(found.text).toContain('Parent')
    expect(found.text).not.toContain('forged')
    expect(found.truncated).toBe(true)
    const fake = await inspect({ query: 'forged' })
    expect(fake.text).toContain('fake\\n- ref=forged')
    expect(fake.text).not.toContain('\n- ref=forged')
    const noMatch = await inspect({ query: 'absent' })
    expect(noMatch).toMatchObject({ text: '', elements: [], matchCount: 0, hasMore: false })
    tree = Array.from({ length: 50_001 }, (_, n) => ({
      role: 'text',
      text: n === 50_000 ? 'beyond limit' : 'ordinary',
    }))
    expect(await inspect({ query: 'beyond limit' })).toMatchObject({
      matchCount: 0,
      scanLimited: true,
      truncated: true,
    })

    for (const replace of ['abort', 'navigate', 'human'] as const) {
      let finish!: (tree: any[]) => void
      let started!: () => void
      const ready = new Promise<void>((resolve) => {
        started = resolve
      })
      read = async () => {
        started()
        return new Promise<any[]>((resolve) => {
          finish = resolve
        })
      }
      const controller = new AbortController()
      const pending = inspect({}, controller.signal)
      const rejection = expect(pending).rejects.toThrow()
      await ready
      if (replace === 'abort') controller.abort()
      if (replace === 'navigate') pages[0]!.emit('framenavigated', pages[0]!.mainFrame())
      if (replace === 'human') item.humanRevision++
      finish(tree)
      await rejection
      expect(item.refs.size).toBe(0)
    }
  } finally {
    await runtime.close()
  }
})

it('rejects unsafe schemes, credentials and protected endpoints without blocking local development', () => {
  expect(validateAgainst(parameters, { action: 'open', url: 'http://localhost:5173/' }).ok).toBe(true)
  expect(validateAgainst(parameters, { action: 'status' }).ok).toBe(true)
  expect(
    validateAgainst(parameters, { action: 'inspect', query: '订单', depth: 0, ref: 'current', pageEpoch: 1 })
      .ok,
  ).toBe(true)
  for (const input of [
    { depth: 21 },
    { depth: 1.5 },
    { query: '' },
    { query: 'x'.repeat(201) },
    { cursor: -1 },
  ])
    expect(validateAgainst(parameters, { action: 'inspect', ...input }).ok).toBe(false)
  expect(validateAgainst(parameters, { action: 'select', values: ['blue', ''] }).ok).toBe(true)
  expect(validateAgainst(parameters, { action: 'select', values: [1] }).ok).toBe(false)
  expect(
    validateAgainst(parameters, {
      action: 'click',
      dialog: { type: 'confirm', message: 'Proceed?', response: 'accept' },
    }).ok,
  ).toBe(true)
  expect(validateAgainst(parameters, { action: 'click', dialog: { response: 'accept' } }).ok).toBe(false)
  expect(validateAgainst(parameters, { action: 'unknown' }).ok).toBe(false)
  expect(validateAgainst(parameters, { action: 'open', url: 123 }).ok).toBe(false)
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@example.com/',
    'http://169.254.169.254/latest/meta-data',
    'http://[::ffff:169.254.1.1]/latest/meta-data',
    'http://[::ffff:100.100.100.200]/latest/meta-data',
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://localhost:3000/_agnes/plugin-stream',
  ])
    expect(() => browserUrl(url)).toThrow()
  expect(browserInstructions({ enabled: false })).toContain("consistent with the user's specified tool")
  expect(browserInstructions({ enabled: true, state: 'ready' })).toContain(
    "always respect the user's explicitly specified browser/tool",
  )
  expect(browserInstructions({ enabled: true, state: 'ready' })).not.toContain('Prefer browser')
  expect(browserInstructions({ enabled: true, state: 'failed' })).toContain('Do not silently replay')
  // Nobody attends a `-p` run to re-enable the browser, so neither the failure nor the "off" note is
  // repeated into every request there; a usable browser and an unconfirmed cleanup still are.
  expect(browserInstructions({ enabled: true, state: 'failed' }, { unattended: true })).toBe('')
  expect(browserInstructions({ enabled: false }, { unattended: true })).toBe('')
  expect(browserInstructions({ enabled: true, state: 'ready' }, { unattended: true })).toContain(
    'optional background tool',
  )
  expect(browserInstructions({ cleanupRequired: true }, { unattended: true })).toContain('cleanup')
  expect(browserUrl('http://localhost:5173/')).toBe('http://localhost:5173/')
  const protectedOrigins = new Set(['http://localhost:3000'])
  for (const host of ['localhost', 'localhost.', '127.0.0.2', '[::1]', '[::ffff:127.0.0.1]']) {
    expect(() => browserUrl(`http://${host}:3000/`, protectedOrigins)).toThrow()
    expect(browserUrl(`http://${host}:5173/`, protectedOrigins)).toContain(':5173/')
  }
})
