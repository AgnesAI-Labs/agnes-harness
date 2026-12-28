import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const {
  app,
  dialog,
  openExternal,
  prepareWorkbench,
  rememberPort,
  startWorkbench,
  stopDesktopDaemon,
  windows,
} = vi.hoisted(() => ({
  app: new EventTarget(),
  dialog: { showErrorBox: vi.fn(), showMessageBox: vi.fn() },
  openExternal: vi.fn().mockResolvedValue(undefined),
  prepareWorkbench: vi.fn(),
  rememberPort: vi.fn(),
  startWorkbench: vi.fn(),
  stopDesktopDaemon: vi.fn(),
  windows: [] as TestWindow[],
}))

const initializeControl = vi.fn(async () => {})
const historyBinding = vi.fn()
let nativeRelease: 'macRelease' | 'windowsRelease' | undefined
vi.mock('../src/computer-transport.mjs', () => ({ computerTransport: () => nativeRelease && {} }))
vi.mock('../src/computer-use.mjs', () => ({
  computerUseController: () => ({ defaults: initializeControl }),
}))
vi.mock('../src/computer-access.mjs', () => ({
  computerAccess: () => ({}),
  bindHistoryRequests: historyBinding,
}))
vi.mock('../src/submission-preview.mjs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/submission-preview.mjs')>()),
  bindSubmissionReview: () => () => {},
}))

const url = 'http://127.0.0.1:4183/'
const portFile = '/synthetic/desktop/workbench-port'
const icon = '/synthetic/desktop/icon.png'
const delay = 1_400

class TestWindow extends EventEmitter {
  load = Promise.withResolvers<void>()
  address = ''
  visible = false
  destroyed = false
  minimized = false
  contents = Object.assign(new EventEmitter(), {
    mainFrame: { url, origin: new URL(url).origin },
    ipc: new EventEmitter(),
    loadURL: vi.fn().mockResolvedValue(undefined),
    session: {
      on: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() },
    },
    setWindowOpenHandler: vi.fn(),
    getURL: () => this.address,
    isDestroyed: () => this.destroyed,
    insertCSS: async () => '',
    send: vi.fn(),
  })
  webContents = this.contents

  constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
    super()
    windows.push(this)
  }

  loadURL = (address: string) => {
    this.address = address
    return this.load.promise
  }

  finishWorkbenchLoad(status = 200) {
    this.contents.emit('did-navigate', {}, this.address, status)
    this.contents.emit('dom-ready')
    this.load.resolve()
  }

  isDestroyed = () => this.destroyed
  isVisible = () => this.visible
  isMinimized = () => this.minimized
  isFullScreen = () => false
  setMenuBarVisibility = vi.fn()
  focus = vi.fn()
  restore = vi.fn(() => {
    this.visible = true
  })
  show = vi.fn(() => {
    this.visible = true
  })
  showInactive = vi.fn(() => {
    this.visible = true
  })

  close = () => {
    this.emit('close')
    this.destroy()
  }

  destroy = () => {
    if (this.destroyed) return
    this.destroyed = true
    this.visible = false
    this.emit('closed')
    if (windows.every((window) => window.destroyed)) app.dispatchEvent(new Event('window-all-closed'))
  }
}

const quit = vi.fn(() => {
  if (!app.dispatchEvent(new Event('before-quit', { cancelable: true }))) return
  for (const window of windows) window.close()
})
const exit = vi.fn()
const getLocale = vi.fn(() => 'en-US')
let packaged = false

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return packaged
    },
    on: (type: string, listener: EventListener) => app.addEventListener(type, listener),
    once: vi.fn(),
    quit,
    exit,
    setName: vi.fn(),
    setAppUserModelId: vi.fn(),
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    getAppPath: () => '/synthetic/desktop',
    getPath: () => '/synthetic/user-data',
    getLocale,
    getVersion: () => '0.1.1',
  },
  session: { defaultSession: { webRequest: {} } },
  BrowserWindow: TestWindow,
  dialog,
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  shell: { openExternal, openPath: vi.fn().mockResolvedValue('') },
  systemPreferences: {},
}))

vi.mock('../src/runtime.mjs', () => ({
  checkDesktopDaemonStatus: vi.fn().mockResolvedValue({ ok: true, running: false }),
  prepareWorkbench,
  readDesktopRuntimeInfo: () => ({
    version: '0.1.1',
    commit: null,
    platform: process.platform,
    arch: process.arch,
    runtimeId: null,
  }),
  rememberPort,
  startWorkbench,
  stopDesktopDaemon,
  workbenchPaths: () => ({ icon, portFile, ...(nativeRelease ? { [nativeRelease]: true } : {}) }),
  workbenchPort: () => 4183,
}))

let ready: ReturnType<typeof Promise.withResolvers<{ url: string }>>
let ended: ReturnType<typeof Promise.withResolvers<{ code: number | null; signal: string | null }>>
let stop: ReturnType<typeof vi.fn>
const listeners: Array<[string, EventListenerOrEventListenerObject]> = []

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.useFakeTimers()
  const addListener = app.addEventListener.bind(app)
  vi.spyOn(app, 'addEventListener').mockImplementation((type, listener) => {
    if (listener) listeners.push([type, listener])
    addListener(type, listener)
  })
  vi.spyOn(process, 'once').mockImplementation(() => process)
  windows.length = 0
  getLocale.mockReturnValue('en-US')
  nativeRelease = undefined
  packaged = false
  ready = Promise.withResolvers<{ url: string }>()
  ended = Promise.withResolvers<{ code: number | null; signal: string | null }>()
  stop = vi.fn(async () => {})
  prepareWorkbench.mockResolvedValue(undefined)
  rememberPort.mockResolvedValue(undefined)
  stopDesktopDaemon.mockResolvedValue({ ok: true, outcome: 'stopped' })
  dialog.showMessageBox.mockResolvedValue({ response: 1 })
  startWorkbench.mockReturnValue({ ready: ready.promise, ended: ended.promise, stop })
})

afterEach(() => {
  for (const [type, listener] of listeners.splice(0)) app.removeEventListener(type, listener)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function start() {
  await import('../src/main.mjs')
  await vi.advanceTimersByTimeAsync(0)
}

async function openFeedback(after = delay) {
  await vi.advanceTimersByTimeAsync(after)
  expect(windows).toHaveLength(1)
  const [feedback] = windows
  expect(feedback.address).toMatch(/^file:/)
  return feedback
}

async function finishFeedbackLoad(feedback: TestWindow) {
  feedback.load.resolve()
  feedback.emit('ready-to-show')
  await vi.advanceTimersByTimeAsync(0)
}

it.each(['macRelease', 'windowsRelease'] as const)(
  'binds %s Computer Use to the workbench origin',
  async (channel) => {
    const setup = Promise.withResolvers<void>()
    initializeControl.mockReturnValueOnce(setup.promise)
    nativeRelease = channel
    packaged = true
    await start()
    ready.resolve({ url: url + '?source=desktop' })
    await vi.advanceTimersByTimeAsync(0)
    expect(dialog.showErrorBox).not.toHaveBeenCalled()
    expect(initializeControl).toHaveBeenCalled()
    expect(historyBinding.mock.calls[0]?.[1]).toBe(new URL(url).origin)
    expect(windows[0]?.options.webPreferences?.additionalArguments).toEqual([
      `--agh-desktop-origin=${new URL(url).origin}`,
      '--agh-control',
      '--agh-release-review',
    ])
    windows[0].finishWorkbenchLoad()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(windows[0].visible).toBe(true)
    expect(windows).toHaveLength(1)
    setup.resolve()
    await vi.advanceTimersByTimeAsync(0)
  },
)

it('routes new-window links only from the trusted workbench main frame', async () => {
  await start()
  ready.resolve({ url })
  await vi.advanceTimersByTimeAsync(0)
  const { contents } = windows[0]
  const handler = contents.setWindowOpenHandler.mock.calls[0][0]
  const external = 'https://example.test/help'
  const internal = `${url}?page=help`
  for (const target of [external, internal]) {
    expect(handler({ url: target, referrer: { url } })).toEqual({ action: 'deny' })
  }
  expect(openExternal).not.toHaveBeenCalled()
  expect(contents.loadURL).not.toHaveBeenCalled()

  const main = { sender: contents, senderFrame: contents.mainFrame }
  const request = (event: object, target: unknown) =>
    contents.ipc.emit('agh:desktop:open-link', event, target)
  request({ ...main, senderFrame: { ...contents.mainFrame } }, external)
  request({ ...main, senderFrame: null }, internal)
  request({ ...main, sender: {} }, external)
  request(main, 'file:///tmp/manual.pdf')
  request(main, 'https://name:password@example.test/')
  contents.mainFrame.origin = 'https://elsewhere.test'
  request(main, external)
  contents.mainFrame.origin = new URL(url).origin
  const preventDefault = vi.fn()
  const iframe = { ...contents.mainFrame }
  contents.emit('will-navigate', { url: external, initiator: iframe, preventDefault })
  contents.emit('will-redirect', { url: external, isMainFrame: true, initiator: iframe, preventDefault })
  expect(preventDefault).toHaveBeenCalledTimes(2)
  expect(openExternal).not.toHaveBeenCalled()
  expect(contents.loadURL).not.toHaveBeenCalled()

  request(main, external)
  request(main, internal)
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(external)
  expect(contents.loadURL).toHaveBeenCalledExactlyOnceWith(internal)
})

it('preserves main-frame MHS mail drafts and the external site fallback', async () => {
  await start()
  ready.resolve({ url })
  await vi.advanceTimersByTimeAsync(0)
  const { contents } = windows[0]
  const draft = 'mailto:support@agnes-ai.com?subject=Question&body=One%0ATwo'
  const fallback = 'https://agh.agnes-ai.cn/'
  const main = { sender: contents, senderFrame: contents.mainFrame }
  const preventDefault = vi.fn()
  contents.mainFrame.url = `${url}?page=mhs`
  contents.emit('will-navigate', { url: draft, initiator: contents.mainFrame, preventDefault })
  expect(preventDefault).toHaveBeenCalledOnce()
  contents.ipc.emit('agh:desktop:open-link', main, fallback)
  contents.ipc.emit('agh:desktop:open-link', main, draft)
  contents.ipc.emit('agh:desktop:open-link', main, `${draft}&cc=other@example.test`)
  contents.mainFrame.url = url
  contents.ipc.emit('agh:desktop:open-link', main, draft)
  expect(openExternal.mock.calls).toEqual([[draft], [fallback], [draft]])
})

it('shows no feedback when the workbench finishes startup before the delay', async () => {
  await start()
  ready.resolve({ url: `${url}?fixture=1#synthetic-launcher-token` })
  await vi.advanceTimersByTimeAsync(0)
  const [main] = windows
  main.finishWorkbenchLoad()
  await vi.advanceTimersByTimeAsync(delay)
  expect(windows).toEqual([main])
  expect(main.address).toBe(`${url}?fixture=1&desktop=1#synthetic-launcher-token`)
  expect(main.visible).toBe(true)
  expect(rememberPort).toHaveBeenCalledWith(portFile, 4183)
  expect(quit).not.toHaveBeenCalled()
})

it('shows localized feedback without activation and hands off after port persistence', async () => {
  const saved = Promise.withResolvers<void>()
  rememberPort.mockReturnValue(saved.promise)
  getLocale.mockReturnValue('zh-CN')
  await start()
  await vi.advanceTimersByTimeAsync(delay - 1)
  expect(windows).toHaveLength(0)
  const feedback = await openFeedback(1)
  expect(feedback.address).toMatch(/zh-CN\.html$/)
  feedback.load.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(feedback.visible).toBe(false)
  await finishFeedbackLoad(feedback)
  expect(feedback.showInactive).toHaveBeenCalled()
  expect(feedback.show).not.toHaveBeenCalled()
  app.dispatchEvent(new Event('second-instance'))
  app.dispatchEvent(new Event('activate'))
  expect(windows).toEqual([feedback])
  expect(feedback.focus).not.toHaveBeenCalled()

  ready.resolve({ url })
  await vi.advanceTimersByTimeAsync(0)
  const main = windows[1]
  expect(main.address).toBe(`${url}?desktop=1`)
  main.minimized = true
  app.dispatchEvent(new Event('activate'))
  app.dispatchEvent(new Event('second-instance'))
  expect(main.visible).toBe(false)
  expect(main.restore).not.toHaveBeenCalled()
  main.minimized = false
  main.finishWorkbenchLoad()
  await vi.advanceTimersByTimeAsync(0)
  expect(rememberPort).toHaveBeenCalledWith(portFile, 4183)
  expect(main.visible).toBe(false)
  expect(feedback.visible).toBe(true)

  saved.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(main.visible).toBe(true)
  expect(feedback.destroyed).toBe(true)
  expect(quit).not.toHaveBeenCalled()
  expect(stop).not.toHaveBeenCalled()
  app.dispatchEvent(new Event('second-instance'))
  expect(main.focus).toHaveBeenCalled()
})

it('discards feedback that has yet to paint when the workbench opens', async () => {
  await start()
  const feedback = await openFeedback()
  ready.resolve({ url })
  await vi.advanceTimersByTimeAsync(0)
  const main = windows[1]
  main.finishWorkbenchLoad()
  await vi.advanceTimersByTimeAsync(0)
  await finishFeedbackLoad(feedback)
  expect(main.visible).toBe(true)
  expect(feedback.destroyed).toBe(true)
  expect(feedback.showInactive).not.toHaveBeenCalled()
})

it('cancels startup when the feedback window closes and a ready result arrives late', async () => {
  await start()
  const feedback = await openFeedback()
  await finishFeedbackLoad(feedback)
  feedback.emit('close')
  ready.resolve({ url })
  await vi.advanceTimersByTimeAsync(0)
  feedback.destroy()
  await vi.advanceTimersByTimeAsync(0)
  app.dispatchEvent(new Event('activate'))
  expect(windows).toEqual([feedback])
  expect(stop).toHaveBeenCalledOnce()
  expect(dialog.showErrorBox).not.toHaveBeenCalled()
})

it('keeps the main window hidden when feedback is closed during port persistence', async () => {
  const saved = Promise.withResolvers<void>()
  rememberPort.mockReturnValue(saved.promise)
  await start()
  const feedback = await openFeedback()
  await finishFeedbackLoad(feedback)
  ready.resolve({ url })
  await vi.advanceTimersByTimeAsync(0)
  const main = windows[1]
  main.finishWorkbenchLoad()
  await vi.advanceTimersByTimeAsync(0)
  feedback.close()
  saved.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(stop).toHaveBeenCalledOnce()
  expect(main.show).not.toHaveBeenCalled()
})

it('clears the delay if the app quits during preflight', async () => {
  const prepared = Promise.withResolvers<void>()
  prepareWorkbench.mockReturnValue(prepared.promise)
  await start()
  quit()
  prepared.resolve()
  await vi.advanceTimersByTimeAsync(delay)
  expect(windows).toHaveLength(0)
  expect(startWorkbench).not.toHaveBeenCalled()
})

it('dismisses visible feedback when quitting and ignores a late result', async () => {
  await start()
  const feedback = await openFeedback()
  await finishFeedbackLoad(feedback)
  quit()
  ready.resolve({ url })
  await vi.advanceTimersByTimeAsync(0)
  expect(feedback.destroyed).toBe(true)
  expect(windows).toEqual([feedback])
  expect(stop).toHaveBeenCalledOnce()
  expect(dialog.showErrorBox).not.toHaveBeenCalled()
})

it.each([
  { stage: 'runtime', packaged: false },
  { stage: 'runtime', packaged: true },
  { stage: 'workbench page', packaged: false },
])('dismisses feedback and reports a $stage failure (packaged=$packaged)', async (fixture) => {
  packaged = fixture.packaged
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  await start()
  const feedback = await openFeedback()
  await finishFeedbackLoad(feedback)
  const failure = new Error(`Synthetic ${fixture.stage} failure`)
  if (fixture.stage === 'runtime') {
    ready.reject(failure)
    ended.resolve({ code: 1, signal: null })
  } else {
    ready.resolve({ url })
    await vi.advanceTimersByTimeAsync(0)
    windows[1].load.reject(failure)
  }
  await vi.advanceTimersByTimeAsync(0)
  expect(feedback.destroyed).toBe(true)
  expect(windows.every((window) => !window.visible)).toBe(true)
  expect(dialog.showErrorBox).toHaveBeenCalledWith('Agnes Harness could not continue', failure.message)
  if (packaged) expect(stderr).not.toHaveBeenCalledWith(`${failure.message}\n`)
  else expect(stderr).toHaveBeenCalledWith(`${failure.message}\n`)
  expect(rememberPort).not.toHaveBeenCalled()
  expect(stop).toHaveBeenCalledOnce()
  expect(exit).toHaveBeenCalledWith(1)
})

it('continues normal startup if loading the feedback document fails', async () => {
  await start()
  const feedback = await openFeedback()
  feedback.load.reject(new Error('Synthetic feedback load failure'))
  await vi.advanceTimersByTimeAsync(0)
  expect(feedback.destroyed).toBe(true)
  expect(quit).not.toHaveBeenCalled()
  ready.resolve({ url })
  await vi.advanceTimersByTimeAsync(0)
  const main = windows[1]
  main.finishWorkbenchLoad()
  await vi.advanceTimersByTimeAsync(0)
  expect(main.visible).toBe(true)
  expect(dialog.showErrorBox).not.toHaveBeenCalled()
})

it('limits the English feedback window to its packaged resources and denies navigation and permissions', async () => {
  await start()
  const feedback = await openFeedback()
  expect(feedback.address).toMatch(/en\.html$/)
  expect(feedback.options.webPreferences).toMatchObject({
    partition: expect.not.stringMatching(/^persist:/),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    javascript: false,
    webviewTag: false,
    devTools: false,
    spellcheck: false,
  })
  expect(feedback.options.webPreferences?.preload).toBeUndefined()
  const { session } = feedback.webContents
  const [blockRequest] = session.webRequest.onBeforeRequest.mock.calls[0]
  for (const [address, resourceType, allowed] of [
    [feedback.address, 'mainFrame', true],
    [new URL('feedback.css', feedback.address).href, 'stylesheet', true],
    [new URL('brand.png', feedback.address).href, 'image', true],
    [new URL('brand.png', feedback.address).href, 'mainFrame', false],
    [new URL('other.html', feedback.address).href, 'mainFrame', false],
    [url, 'xhr', false],
    ['https://example.invalid/', 'mainFrame', false],
  ]) {
    const reply = vi.fn()
    blockRequest({ url: address, resourceType }, reply)
    expect(reply).toHaveBeenCalledWith({ cancel: !allowed })
  }
  const preventDefault = vi.fn()
  feedback.webContents.emit('will-frame-navigate', { preventDefault })
  expect(preventDefault).toHaveBeenCalled()
  expect(feedback.webContents.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: 'deny' })
  expect(session.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false)
  const reply = vi.fn()
  session.setPermissionRequestHandler.mock.calls[0][0](feedback.webContents, 'media', reply)
  expect(reply).toHaveBeenCalledWith(false)
})

it.runIf(process.platform === 'darwin')(
  'reopens a verified workbench on macOS without restarting feedback',
  async () => {
    await start()
    ready.resolve({ url })
    await vi.advanceTimersByTimeAsync(0)
    const [first] = windows
    first.finishWorkbenchLoad()
    await vi.advanceTimersByTimeAsync(0)
    first.close()
    app.dispatchEvent(new Event('activate'))
    app.dispatchEvent(new Event('activate'))
    await vi.advanceTimersByTimeAsync(delay)
    expect(windows).toHaveLength(2)
    const second = windows[1]
    expect(second.address).toBe(`${url}?desktop=1`)
    expect(second.visible).toBe(false)
    second.finishWorkbenchLoad()
    await vi.advanceTimersByTimeAsync(0)
    expect(second.visible).toBe(true)
    expect(startWorkbench).toHaveBeenCalledOnce()
    expect(stop).not.toHaveBeenCalled()
  },
)

it.each([
  {
    locale: 'en-US',
    title: 'Previous Background Service Is Running',
    confirmButton: 'Stop Previous Service & Continue',
    cancelButton: 'Cancel',
  },
  {
    locale: 'zh-CN',
    title: '旧版后台服务仍在运行',
    confirmButton: '停止旧服务并继续',
    cancelButton: '取消',
  },
])(
  'recovers from E_DESKTOP_RUNTIME_MISMATCH after $locale confirmation by stopping the old daemon and relaunching once',
  async ({ locale, title, confirmButton, cancelButton }) => {
    getLocale.mockReturnValue(locale)
    const callOrder: string[] = []
    const secondReady = Promise.withResolvers<{ url: string }>()
    const secondEnded = Promise.withResolvers<{ code: number | null; signal: string | null }>()
    const secondStop = vi.fn(async () => {})
    stop.mockImplementation(async () => {
      callOrder.push('stop-first-workbench')
    })
    const promptChoice = Promise.withResolvers<{ response: number }>()
    dialog.showMessageBox.mockImplementation(() => {
      callOrder.push('show-confirm')
      return promptChoice.promise
    })
    stopDesktopDaemon.mockImplementation(async () => {
      callOrder.push('stop-daemon')
      return { ok: true, outcome: 'stopped' }
    })
    startWorkbench
      .mockReturnValueOnce({ ready: ready.promise, ended: ended.promise, stop })
      .mockImplementationOnce(() => {
        callOrder.push('start-second-workbench')
        return { ready: secondReady.promise, ended: secondEnded.promise, stop: secondStop }
      })

    await start()
    const feedback = await openFeedback()
    await finishFeedbackLoad(feedback)

    ready.reject(
      Object.assign(new Error('Old desktop daemon is running'), { code: 'E_DESKTOP_RUNTIME_MISMATCH' }),
    )
    ended.resolve({ code: 1, signal: null })
    await vi.advanceTimersByTimeAsync(0)

    expect(feedback.destroyed).toBe(true)
    expect(dialog.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
        title,
        buttons: [confirmButton, cancelButton],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      }),
    )
    expect(stopDesktopDaemon).not.toHaveBeenCalled()

    promptChoice.resolve({ response: 0 })
    await vi.advanceTimersByTimeAsync(0)

    expect(callOrder).toEqual([
      'stop-first-workbench',
      'show-confirm',
      'stop-daemon',
      'start-second-workbench',
    ])
    expect(startWorkbench).toHaveBeenCalledTimes(2)

    secondReady.resolve({ url })
    await vi.advanceTimersByTimeAsync(0)
    const main = windows.at(-1)
    if (!main) throw new Error('expected main window')
    main.finishWorkbenchLoad()
    await vi.advanceTimersByTimeAsync(0)

    expect(main.visible).toBe(true)
    expect(dialog.showErrorBox).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()
    expect(exit).not.toHaveBeenCalled()
  },
)

it('quits cleanly without stopping the daemon or showing an error box when runtime mismatch recovery is cancelled', async () => {
  dialog.showMessageBox.mockResolvedValue({ response: 1 })
  await start()
  const feedback = await openFeedback()
  await finishFeedbackLoad(feedback)

  ready.reject(
    Object.assign(new Error('Old desktop daemon is running'), { code: 'E_DESKTOP_RUNTIME_MISMATCH' }),
  )
  ended.resolve({ code: 1, signal: null })
  await vi.advanceTimersByTimeAsync(0)

  expect(feedback.destroyed).toBe(true)
  expect(stop).toHaveBeenCalledOnce()
  expect(dialog.showMessageBox).toHaveBeenCalledOnce()
  expect(stopDesktopDaemon).not.toHaveBeenCalled()
  expect(startWorkbench).toHaveBeenCalledOnce()
  expect(dialog.showErrorBox).not.toHaveBeenCalled()
  expect(quit).toHaveBeenCalledOnce()
  expect(exit).not.toHaveBeenCalled()
})

it('shows an error box and does not relaunch when stopDesktopDaemon fails during mismatch recovery', async () => {
  dialog.showMessageBox.mockResolvedValue({ response: 0 })
  stopDesktopDaemon.mockResolvedValue({ ok: false, reason: 'daemon-stop-timeout' })
  await start()

  ready.reject(
    Object.assign(new Error('Old desktop daemon is running'), { code: 'E_DESKTOP_RUNTIME_MISMATCH' }),
  )
  ended.resolve({ code: 1, signal: null })
  await vi.advanceTimersByTimeAsync(0)

  expect(stopDesktopDaemon).toHaveBeenCalledOnce()
  expect(startWorkbench).toHaveBeenCalledOnce()
  expect(dialog.showErrorBox).toHaveBeenCalledWith(
    'Agnes Harness could not continue',
    expect.stringContaining('daemon-stop-timeout'),
  )
  expect(exit).toHaveBeenCalledWith(1)
})

it('fails closed without looping when the relaunched workbench hits E_DESKTOP_RUNTIME_MISMATCH again', async () => {
  dialog.showMessageBox.mockResolvedValue({ response: 0 })
  const secondReady = Promise.withResolvers<{ url: string }>()
  const secondEnded = Promise.withResolvers<{ code: number | null; signal: string | null }>()
  const secondStop = vi.fn(async () => {})
  startWorkbench
    .mockReturnValueOnce({ ready: ready.promise, ended: ended.promise, stop })
    .mockReturnValueOnce({ ready: secondReady.promise, ended: secondEnded.promise, stop: secondStop })

  await start()

  ready.reject(Object.assign(new Error('First runtime mismatch'), { code: 'E_DESKTOP_RUNTIME_MISMATCH' }))
  ended.resolve({ code: 1, signal: null })
  await vi.advanceTimersByTimeAsync(0)

  secondReady.reject(
    Object.assign(new Error('Second runtime mismatch'), { code: 'E_DESKTOP_RUNTIME_MISMATCH' }),
  )
  secondEnded.resolve({ code: 1, signal: null })
  await vi.advanceTimersByTimeAsync(0)

  expect(dialog.showMessageBox).toHaveBeenCalledOnce()
  expect(stopDesktopDaemon).toHaveBeenCalledOnce()
  expect(startWorkbench).toHaveBeenCalledTimes(2)
  expect(secondStop).toHaveBeenCalledOnce()
  expect(dialog.showErrorBox).toHaveBeenCalledWith(
    'Agnes Harness could not continue',
    'Second runtime mismatch',
  )
  expect(exit).toHaveBeenCalledWith(1)
})

it('skips the mismatch confirmation dialog for non-mismatch startup errors', async () => {
  await start()
  ready.reject(Object.assign(new Error('Synthetic port error'), { code: 'EADDRINUSE' }))
  ended.resolve({ code: 1, signal: null })
  await vi.advanceTimersByTimeAsync(0)

  expect(dialog.showMessageBox).not.toHaveBeenCalled()
  expect(stopDesktopDaemon).not.toHaveBeenCalled()
  expect(startWorkbench).toHaveBeenCalledOnce()
  expect(dialog.showErrorBox).toHaveBeenCalledWith('Agnes Harness could not continue', 'Synthetic port error')
  expect(exit).toHaveBeenCalledWith(1)
})
