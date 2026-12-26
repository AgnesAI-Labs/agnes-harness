import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, parse } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  app,
  BrowserWindow,
  dialog,
  session as electronSession,
  ipcMain,
  Menu,
  safeStorage,
  shell,
  systemPreferences,
} from 'electron'
import { bindHistoryRequests, computerAccess } from './computer-access.mjs'
import { computerTransport } from './computer-transport.mjs'
import { computerUseController } from './computer-use.mjs'
import { bindHandoffs } from './handoff.mjs'
import { prepareWorkbench, rememberPort, startWorkbench, workbenchPaths, workbenchPort } from './runtime.mjs'
import { bindSubmissionReview, reviewArgument } from './submission-preview.mjs'

const APP_NAME = 'Agnes Harness'
const APP_ID = 'com.agnesai.harness.desktop'
const TITLEBAR_HEIGHT = 36
const CAPTION_CHANNEL = 'agh:desktop:caption'
const CAPTION_MENU_NAMES = new Set(['file', 'edit', 'view', 'help'])
const MHS_MAIL_RECIPIENTS = new Set(['support@agnes-ai.com', 'support@agnes-ai.cn'])
const CAPTION_PRELOAD = fileURLToPath(new URL('../dist/titlebar.cjs', import.meta.url))
const CAPTION_CSS = new URL('./titlebar.css', import.meta.url)
const macOS = process.platform === 'darwin' // guards-allow-platform: native app lifecycle and permissions.
const windows = process.platform === 'win32' // guards-allow-platform: taskbar grouping identity.

app.setName(APP_NAME)
if (windows) app.setAppUserModelId(APP_ID)

let workbench
let windowConfig
let mainWindow
let shuttingDown = false
let canQuit = false
let quitHandlerInstalled = false
let startupFailed = false

function parsedUrl(value) {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

function workbenchUrl(url, origin) {
  return url?.protocol === 'http:' && url.origin === origin && !url.username && !url.password
}

function openExternal(url) {
  if (url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) {
    void shell.openExternal(url.href).catch(() => undefined)
  }
}

function mhsMailDraft(url, source) {
  if (url?.protocol !== 'mailto:' || !MHS_MAIL_RECIPIENTS.has(url.pathname) || url.hash) return
  if (source?.pathname !== '/' || source.searchParams.get('page') !== 'mhs') return
  const fields = []
  const seen = new Set()
  for (const [name, value] of url.searchParams) {
    if ((name !== 'subject' && name !== 'body') || seen.has(name)) return
    // MHS separates form values with line feeds in the body. Mail headers stay single-line.
    const singleLine = name === 'body' ? value.replaceAll('\n', '') : value
    if ([...singleLine].some((character) => character < ' ' || character === '\x7f')) return
    seen.add(name)
    fields.push(`${name}=${encodeURIComponent(value)}`)
  }
  return `mailto:${url.pathname}${fields.length ? `?${fields.join('&')}` : ''}`
}

function isolatedCloudOrigin(value, workbenchOrigin) {
  const url = parsedUrl(value)
  if (
    url &&
    value === url.origin &&
    url.protocol === 'http:' &&
    url.hostname === '127.0.0.1' &&
    url.port &&
    url.origin !== workbenchOrigin
  )
    return url.origin
}

function captionColors(symbolColor) {
  // Electron parses an alpha colour for the native overlay above the Web title bar.
  return { color: '#00000000', symbolColor, height: TITLEBAR_HEIGHT }
}

function installCaption(window, origin) {
  const css = readFileSync(CAPTION_CSS, 'utf8')
  const contents = window.webContents
  const firstStyle = Promise.withResolvers()
  const setFullscreen = (active) => {
    if (!contents.isDestroyed() && workbenchUrl(parsedUrl(contents.getURL()), origin)) {
      contents.send(CAPTION_CHANNEL, { type: 'fullscreen', active })
    }
  }
  window.on('enter-full-screen', () => setFullscreen(true))
  window.on('leave-full-screen', () => setFullscreen(false))
  contents.on('dom-ready', () => {
    if (!workbenchUrl(parsedUrl(contents.getURL()), origin)) return
    setFullscreen(window.isFullScreen())
    void contents.insertCSS(css).then(firstStyle.resolve, firstStyle.reject)
  })
  return firstStyle.promise
}

function receiveCaptionAction(event, action) {
  const window = mainWindow
  if (!window || window.isDestroyed() || !windowConfig) return
  const contents = window.webContents
  if (event.sender !== contents || event.senderFrame !== contents.mainFrame) return
  if (!workbenchUrl(parsedUrl(event.senderFrame.url), windowConfig.origin)) return

  if (
    action?.type === 'theme' &&
    !macOS &&
    typeof action.color === 'string' &&
    /^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\))$/iu.test(action.color)
  ) {
    window.setTitleBarOverlay(captionColors(action.color))
    return
  }
  if (action?.type !== 'menu' || macOS || !CAPTION_MENU_NAMES.has(action.name)) return
  const factor = contents.getZoomFactor()
  const x = Math.round(action.x * factor)
  const y = Math.round(action.y * factor)
  const { width, height } = window.getContentBounds()
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > width || y < 0 || y > height) return
  Menu.getApplicationMenu()?.getMenuItemById(action.name)?.submenu?.popup({ window, x, y })
}

function installWindowPolicy(window, origin, cloudFrameOrigin) {
  const contents = window.webContents
  const navigate = (event) => {
    const url = parsedUrl(event.url)
    if (!workbenchUrl(url, origin)) {
      event.preventDefault()
      openExternal(url)
    }
  }
  contents.on('will-navigate', (event) => {
    const target = parsedUrl(event.url)
    const source = parsedUrl(contents.mainFrame.url)
    if (event.initiator === contents.mainFrame && workbenchUrl(source, origin)) {
      const draft = mhsMailDraft(target, source)
      if (draft) {
        event.preventDefault()
        void shell.openExternal(draft).catch(() => undefined)
        return
      }
    }
    navigate(event)
  })
  contents.on('will-redirect', (event) => {
    if (event.isMainFrame) navigate(event)
  })
  contents.on('will-attach-webview', (event) => event.preventDefault())
  contents.setWindowOpenHandler(({ url: requested }) => {
    const url = parsedUrl(requested)
    if (workbenchUrl(url, origin)) {
      void contents.loadURL(url.href).catch(() => undefined)
    } else {
      openExternal(url)
    }
    return { action: 'deny' }
  })

  const trusted = (sender, details, url) =>
    sender === contents && details.isMainFrame && workbenchUrl(parsedUrl(url), origin)
  const trustedCloudClipboard = (sender, details, requestingOrigin) => {
    if (
      !cloudFrameOrigin ||
      sender !== contents ||
      details.isMainFrame ||
      (requestingOrigin !== undefined && requestingOrigin !== cloudFrameOrigin) ||
      (details.embeddingOrigin && details.embeddingOrigin !== origin)
    )
      return false
    const mainFrame = contents.mainFrame
    const requested = parsedUrl(details.requestingUrl)
    // The Web server supplies this distinct origin over IPC. Only its direct Cloud document
    // under the current workbench gets delegated clipboard writes, matching the iframe's allow.
    return (
      workbenchUrl(parsedUrl(mainFrame.url), origin) &&
      workbenchUrl(requested, cloudFrameOrigin) &&
      requested.pathname === '/' &&
      requested.searchParams.getAll('remote').length === 1 &&
      mainFrame.frames.some((frame) => frame.url === requested.href)
    )
  }
  contents.session.setPermissionCheckHandler((sender, permission, requestingOrigin, details) => {
    if (permission === 'clipboard-sanitized-write') {
      return (
        trusted(sender, details, requestingOrigin) || trustedCloudClipboard(sender, details, requestingOrigin)
      )
    }
    if (!trusted(sender, details, requestingOrigin)) return false
    return (
      permission === 'media' &&
      details.mediaType === 'audio' &&
      (!macOS || systemPreferences.getMediaAccessStatus('microphone') === 'granted')
    )
  })
  contents.session.setPermissionRequestHandler((sender, permission, reply, details) => {
    if (permission === 'clipboard-sanitized-write') {
      return reply(trusted(sender, details, details.requestingUrl) || trustedCloudClipboard(sender, details))
    }
    if (!trusted(sender, details, details.requestingUrl)) return reply(false)
    const microphone =
      permission === 'media' && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio'
    if (microphone && macOS) {
      void systemPreferences.askForMediaAccess('microphone').then(reply, () => reply(false))
      return
    }
    reply(microphone)
  })
}

function fail(error) {
  if (shuttingDown) return
  startupFailed = true
  const title = app.getLocale().startsWith('zh')
    ? 'Agnes Harness 无法运行'
    : 'Agnes Harness could not continue'
  dialog.showErrorBox(title, error.message)
  if (quitHandlerInstalled) app.quit()
  else app.exit(1)
}

function focusWorkbench() {
  if (shuttingDown || !windowConfig) return
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    if (mainWindow.isVisible()) mainWindow.focus()
    return
  }

  const { url, origin, cloudFrameOrigin, icon, portFile, port } = windowConfig
  const window = new BrowserWindow({
    title: APP_NAME,
    width: 1280,
    height: 850,
    minWidth: 760,
    minHeight: 540,
    titleBarStyle: 'hidden',
    ...(macOS
      ? { trafficLightPosition: { x: 14, y: 11 } }
      : { titleBarOverlay: captionColors(), autoHideMenuBar: true }),
    icon,
    show: false,
    webPreferences: {
      partition: 'persist:agnes-harness-workbench',
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      devTools: !app.isPackaged,
      preload: CAPTION_PRELOAD,
      additionalArguments: [
        `--agh-desktop-origin=${origin}`,
        ...(windowConfig.control ? ['--agh-control'] : []),
        ...(windowConfig.review ? [windowConfig.review] : []),
      ],
    },
  })
  mainWindow = window
  if (!macOS) window.setMenuBarVisibility(false)
  installWindowPolicy(window, origin, cloudFrameOrigin)
  const captionReady = installCaption(window, origin)
  window.once('closed', () => {
    mainWindow = undefined
  })
  window.webContents.on('render-process-gone', () =>
    fail(new Error('The workbench window stopped responding')),
  )
  let responseSucceeded = false
  window.webContents.once('did-navigate', (_event, loadedUrl, status) => {
    responseSucceeded = status >= 200 && status < 300 && workbenchUrl(parsedUrl(loadedUrl), origin)
  })
  void Promise.all([window.loadURL(url), captionReady])
    .then(async () => {
      if (window.isDestroyed() || shuttingDown) return
      if (responseSucceeded && workbenchUrl(parsedUrl(window.webContents.getURL()), origin)) {
        await rememberPort(portFile, port)
      }
      if (!window.isDestroyed() && !shuttingDown) window.show()
    })
    .catch((error) => {
      if (!window.isDestroyed()) fail(error)
    })
}

function installMenu() {
  const zh = app.getLocale().startsWith('zh')
  const file = {
    id: 'file',
    label: zh ? '文件' : 'File',
    submenu: [{ role: 'close', label: zh ? '关闭窗口' : 'Close Window' }],
  }
  const edit = {
    id: 'edit',
    label: zh ? '编辑' : 'Edit',
    submenu: [
      { role: 'undo', label: zh ? '撤销' : 'Undo' },
      { role: 'redo', label: zh ? '重做' : 'Redo' },
      { type: 'separator' },
      { role: 'cut', label: zh ? '剪切' : 'Cut' },
      { role: 'copy', label: zh ? '复制' : 'Copy' },
      { role: 'paste', label: zh ? '粘贴' : 'Paste' },
      { role: 'selectAll', label: zh ? '全选' : 'Select All' },
    ],
  }
  const view = {
    id: 'view',
    label: zh ? '视图' : 'View',
    submenu: [
      { role: 'reload', label: zh ? '重新加载' : 'Reload' },
      { type: 'separator' },
      { role: 'resetZoom', label: zh ? '实际大小' : 'Actual Size' },
      { role: 'zoomIn', label: zh ? '放大' : 'Zoom In' },
      { role: 'zoomOut', label: zh ? '缩小' : 'Zoom Out' },
      { role: 'togglefullscreen', label: zh ? '切换全屏' : 'Toggle Full Screen' },
    ],
  }
  const help = {
    id: 'help',
    label: zh ? '帮助' : 'Help',
    submenu: [
      {
        label: zh ? '使用文档' : 'Documentation',
        click: () =>
          openExternal(
            new URL(
              `https://github.com/AgnesAI-Labs/agnes-harness/blob/main/docs/README${zh ? '.zh-CN' : ''}.md`,
            ),
          ),
      },
    ],
  }
  const template = [
    ...(macOS ? [{ role: 'appMenu' }] : [file]),
    edit,
    view,
    ...(macOS ? [{ role: 'windowMenu' }] : []),
    help,
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
  ipcMain.on(CAPTION_CHANNEL, receiveCaptionAction)
}

// Keep candidate identity and resolution functions exclusively in the main process.
// A view is disposable. Navigating retires its generation, never the decision.
export function bindComputerCards(ipc, window, local, visible) {
  const pending = new Map()
  let generation = 0
  let view
  let mounted

  function navigate() {
    view = mounted = undefined
  }
  function send(item, phase) {
    if (view && !view.contents.isDestroyed() && view.contents.mainFrame === view.frame)
      view.contents.send('agh:control:card', { ...item.card, phase, viewGeneration: generation })
  }
  function present() {
    if (!view?.session || mounted || !visible(view.session)) return
    for (const item of pending.values()) {
      if (item.card.session !== view.session || item.contents !== view.contents) continue
      if (item.expired()) return item.cancel()
      mounted = item
      generation++
      send(item, item.verifying ? 'verifying' : 'pending')
      return
    }
  }
  ipc.on('agh:control:view', (event, session) => {
    if (!local(event)) return
    navigate()
    // A vacant region is required to display a card. An attached but busy
    // region may leave a request pending behind an ordinary review.
    if (session && !visible(session)) return
    view = { session, contents: event.sender, frame: event.senderFrame }
    present()
  })
  function current(event, answer) {
    return (
      mounted &&
      !mounted.verifying &&
      local(event) &&
      event.sender === view.contents &&
      event.senderFrame === view.frame &&
      visible(view.session) &&
      answer?.id === mounted.card.id &&
      answer.revision === mounted.card.revision &&
      answer.viewGeneration === generation
    )
  }
  ipc.on('agh:control:unavailable', (event, ref) => {
    if (current(event, ref)) mounted.cancel()
  })
  ipc.on('agh:control:answer', (event, answer) => {
    if (!current(event, answer) || Object.keys(answer).length !== 4) return
    const item = mounted
    if (item.expired()) return item.cancel()
    const win = window()
    const { term } = answer
    if (!item.card.allowedTerms.includes(term)) return
    if (
      !win.isVisible() ||
      win.isMinimized() ||
      !win.isFocused() ||
      (term === 'persistent' && !safeStorage.isEncryptionAvailable())
    ) {
      return item.cancel()
    }
    item.answer(term)
  })

  function ask(request, signal) {
    const { session, mode, toolUseId, verb } = request
    const contents = window()?.webContents
    const candidate = request.choices ? request.choices.length === 1 && request.choices[0] : request.app
    const reason = request.reason
    const id = request.id ?? randomUUID()
    const key = JSON.stringify([session, id])
    const revision = request.revision ?? 1
    // Older one-shot requests have no Core deadline. Their existing caller's
    // AbortSignal owns the entire lifetime, including target verification.
    const expiry = request.expiresAt ?? request.deadline ?? null
    const deadline = typeof expiry === 'string' ? Date.parse(expiry) : expiry
    if (
      !contents ||
      contents.isDestroyed() ||
      !visible(session) ||
      signal.aborted ||
      view?.contents !== contents ||
      view.frame !== contents.mainFrame ||
      !Array.isArray(request.allowedTerms) ||
      !request.allowedTerms.includes('cancel') ||
      !candidate ||
      typeof candidate.name !== 'string' ||
      typeof candidate.bundle !== 'string' ||
      typeof id !== 'string' ||
      !id ||
      pending.has(key) ||
      !Number.isSafeInteger(revision) ||
      revision <= 0 ||
      (deadline !== null && (!Number.isSafeInteger(deadline) || deadline <= Date.now())) ||
      ![
        'app',
        'step',
        'newInstance',
        'closeWindow',
        'paste',
        'resume',
        'launch',
        'login',
        'verification',
        'user_action',
      ].includes(reason)
    )
      throw Error('APP_APPROVAL_UNAVAILABLE')
    const { name, bundle, publisher, running, index } = candidate
    const strong = candidate.strong === true
    const app = { name, bundle, publisher, strong, running }
    const terms = reason === 'app' ? ['cancel', 'session'] : ['cancel', 'once']
    if (reason === 'app' && strong && safeStorage.isEncryptionAvailable()) terms.push('persistent')
    const allowedTerms = terms.filter((term) => request.allowedTerms.includes(term))
    if (allowedTerms.length < 2) throw Error('APP_APPROVAL_UNAVAILABLE')
    const card = { id, revision, session, toolUseId, reason, mode, verb, app, deadline, allowedTerms }
    return new Promise((resolve) => {
      let timer
      function finish(choice) {
        if (!pending.delete(key)) return
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        if (mounted === item) {
          send(item, 'closed')
          mounted = undefined
        }
        resolve(choice)
        present()
      }
      const cancel = () => finish(null)
      const item = {
        card,
        contents,
        cancel,
        verifying: false,
        expired: () => signal.aborted || (deadline !== null && Date.now() >= deadline),
        answer(term) {
          const choice = { term, index }
          if (term === 'cancel') return finish(choice)
          item.verifying = true
          send(item, 'verifying')
          resolve(choice)
        },
      }
      pending.set(key, item)
      signal.addEventListener('abort', cancel, { once: true })
      if (deadline !== null) {
        const expire = () => {
          if (item.expired()) cancel()
          else timer = setTimeout(expire, Math.min(deadline - Date.now(), 2147483647))
        }
        expire()
      }
      present()
    })
  }
  function close() {
    navigate()
    for (const item of pending.values()) item.cancel()
  }
  return { ask, navigate, close, pending: () => !!mounted }
}

async function installComputerAccess(paths, origin, transport) {
  const css = readFileSync(new URL('./computer-card.css', import.meta.url), 'utf8')
  function local(event) {
    const contents = mainWindow?.webContents
    return (
      contents &&
      !contents.isDestroyed() &&
      event.sender === contents &&
      event.senderFrame === contents.mainFrame &&
      workbenchUrl(parsedUrl(event.senderFrame.url), origin)
    )
  }
  function localSession(address) {
    const url = parsedUrl(address)
    return (
      workbenchUrl(url, origin) &&
      url.pathname === '/' &&
      url.searchParams.getAll('session').length === 1 &&
      !url.searchParams.has('remote') &&
      !url.searchParams.has('page') &&
      !url.searchParams.has('settings') &&
      url.searchParams.get('session')
    )
  }
  function visible(session, handoff = false) {
    if (handoff && (!mainWindow?.isVisible() || mainWindow.isMinimized())) return false
    return !!session && localSession(mainWindow?.webContents.getURL()) === session
  }
  const cards = bindComputerCards(ipcMain, () => mainWindow, local, visible)
  const access = computerAccess(
    paths.home,
    safeStorage,
    (pane) => shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_' + pane),
    cards.ask,
    visible,
    (id) => {
      if (mainWindow && !mainWindow.isDestroyed())
        mainWindow.webContents.send('agh:control:preview-changed', id)
    },
    bindHandoffs(ipcMain, () => mainWindow, local, visible, css),
  )
  const controller = computerUseController(paths, dialog, app.getLocale().startsWith('zh'), access)
  await controller
    .defaults()
    .catch(() => console.warn('Could not initialize Computer Use. Retry from Plugins.'))
  const close = bindSubmissionReview(paths, ipcMain, access, {
    enabled: controller.enabled,
    transport,
    local,
    visible,
    pending: cards.pending,
    focused: () => mainWindow.isFocused(),
  })
  bindHistoryRequests(
    electronSession.defaultSession.webRequest,
    origin,
    () => mainWindow?.webContents,
    access,
  )
  app.on('browser-window-created', (_event, window) => {
    // Use the event URL: getURL() may already refer to the next session.
    window.webContents.on('did-navigate-in-page', (_event, address, mainFrame) => {
      if (mainFrame && mainWindow === window) {
        cards.navigate()
        access.viewChanged(localSession(address))
        window.webContents.send('agh:control:refresh')
      }
    })
    const leave = () => {
      if (mainWindow === window) access.viewChanged()
    }
    window.webContents.on('did-start-navigation', (details) => {
      if (mainWindow === window && details.isMainFrame && !details.isSameDocument) cards.navigate()
    })
    window.webContents.on('did-navigate', leave)
    window.on('hide', leave)
    window.on('minimize', leave)
    window.once('closed', () => {
      if (!mainWindow || mainWindow === window) {
        cards.close()
        access.viewChanged()
        controller.cancelGuide()
      }
    })
  })
  app.once('will-quit', () => {
    cards.close()
    controller.cancelGuide()
    close()
  })
  ipcMain.handle('agh:control:settings', async (event, action, value) => {
    if (
      !local(event) ||
      typeof action !== 'string' ||
      (action === 'animation' ? typeof value !== 'boolean' : value !== undefined && typeof value !== 'string')
    )
      throw Error('Not available')
    if (
      action !== 'status' &&
      action !== 'summary' &&
      (!mainWindow.isFocused() ||
        new URL(event.senderFrame.url).searchParams.has('remote') ||
        new URL(event.senderFrame.url).searchParams.get('page') !== 'plugins')
    )
      throw Error('Open Plugins')
    try {
      return await controller.handle(action, value)
    } catch {
      throw Error('Computer Use setup failed')
    }
  })
}

async function launch() {
  const paths = workbenchPaths({
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    userData: app.getPath('userData'),
    packaged: app.isPackaged,
  })
  const port = workbenchPort(process.env, paths.portFile)
  await prepareWorkbench(paths, port)
  if (shuttingDown) return

  if (macOS) app.dock?.setIcon(paths.icon)
  workbench = startWorkbench(paths, port, app.getLocale().startsWith('zh') ? 'zh-CN' : 'en')
  const { url, cloudFrameOrigin } = await workbench.ready
  if (shuttingDown) return

  void workbench.ended.then(({ code, signal }) => {
    fail(new Error(`The local Harness runtime stopped (${code ?? signal ?? 'unknown'})`))
  })
  const origin = new URL(url).origin
  windowConfig = {
    url,
    origin,
    cloudFrameOrigin: isolatedCloudOrigin(cloudFrameOrigin, origin),
    icon: paths.icon,
    portFile: paths.portFile,
    port,
  }
  const transport = computerTransport(process.platform) // guards-allow-platform: select a supported native control transport.
  if (
    transport &&
    (paths.macDevelopment || paths.macRelease || paths.windowsDevelopment || paths.windowsRelease)
  ) {
    windowConfig.control = true
    windowConfig.review = reviewArgument(paths)
    await installComputerAccess(paths, origin, transport)
  }
  installMenu()
  if (!shuttingDown) focusWorkbench()
}

function startApplication() {
  const userData = process.env.AGH_DESKTOP_USER_DATA
  if (userData !== undefined) {
    if (!isAbsolute(userData) || (windows && parse(userData).root.length <= 1)) {
      throw new Error('AGH_DESKTOP_USER_DATA must be an absolute directory')
    }
    mkdirSync(userData, { recursive: true, mode: 0o700 })
    app.setPath('userData', userData)
    app.setPath('sessionData', userData)
  }
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  app.on('second-instance', focusWorkbench)
  app.on('activate', focusWorkbench)
  app.on('window-all-closed', () => {
    if (!macOS) app.quit()
  })
  app.on('before-quit', (event) => {
    if (canQuit) return
    event.preventDefault()
    if (shuttingDown) return
    shuttingDown = true
    const finishQuit = () => {
      canQuit = true
      if (startupFailed) app.exit(1)
      else app.quit()
    }
    void Promise.resolve(workbench?.stop()).then(finishQuit, finishQuit)
  })
  quitHandlerInstalled = true
  process.once('SIGINT', () => app.quit())
  process.once('SIGTERM', () => app.quit())
  void app.whenReady().then(launch).catch(fail)
}

try {
  startApplication()
} catch (error) {
  fail(error)
}
