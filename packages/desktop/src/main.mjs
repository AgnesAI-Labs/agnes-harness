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
  nativeImage,
  shell,
  systemPreferences,
} from 'electron'
import { bindHistoryRequests, computerAccess } from './computer-access.mjs'
import { computerTransport } from './computer-transport.mjs'
import { computerUseController } from './computer-use.mjs'
import { bindHandoffs } from './handoff.mjs'
import { installMhsPresentation } from './mhs-presentation.mjs'
import {
  checkDesktopDaemonStatus,
  prepareWorkbench,
  readDesktopRuntimeInfo,
  rememberPort,
  startWorkbench,
  stopDesktopDaemon,
  workbenchPaths,
  workbenchPort,
} from './runtime.mjs'
import { isDesktopRuntimeMismatchError, recoverDesktopRuntimeMismatch } from './runtime-mismatch.mjs'
import { createStartupFeedback } from './startup-feedback.mjs'
import { bindSubmissionReview, reviewArgument } from './submission-preview.mjs'
import { createUpdaterController } from './updater/controller.mjs'
import { resolveMacAppBundlePath } from './updater/installer-macos.mjs'

const APP_NAME = 'Agnes Harness'
const APP_ID = 'com.agnesai.harness.desktop'
const TITLEBAR_HEIGHT = 36
const STARTUP_FEEDBACK_DELAY_MS = 1_400
const CAPTION_CHANNEL = 'agh:desktop:caption'
const OPEN_LINK_CHANNEL = 'agh:desktop:open-link'
const UPDATER_CHANNELS = Object.freeze({
  getState: 'agh:desktop:updater:get-state',
  check: 'agh:desktop:updater:check',
  cancel: 'agh:desktop:updater:cancel',
  install: 'agh:desktop:updater:install',
  openManual: 'agh:desktop:updater:open-manual',
  openRelease: 'agh:desktop:updater:open-release',
  state: 'agh:desktop:updater:state',
  navigateDiagnostics: 'agh:desktop:updater:navigate-diagnostics',
})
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
let mainWindowReady = false
let initialStartup = true
let startupFeedbackTimer
let startupFeedbackWindow
let startupCancelled = false
let updater
let runtimeInfo
let shuttingDown = false
let installingUpdate = false
let canQuit = false
let quitHandlerInstalled = false
let startupFailed = false
let menuInstalled = false
let updaterIpcInstalled = false
let lastMenuReadyVersion = null
let pendingNavigateDiagnostics = false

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

function isTrustedMainFrame(event) {
  const window = mainWindow
  if (!window || window.isDestroyed() || !windowConfig) return false
  const contents = window.webContents
  if (event.sender !== contents || event.senderFrame !== contents.mainFrame) return false
  return workbenchUrl(parsedUrl(event.senderFrame.url), windowConfig.origin)
}

function sendToTrustedWorkbench(channel, payload) {
  const window = mainWindow
  if (!window || window.isDestroyed() || !windowConfig) return
  const contents = window.webContents
  if (contents.isDestroyed() || !workbenchUrl(parsedUrl(contents.getURL()), windowConfig.origin)) return
  if (payload === undefined) contents.send(channel)
  else contents.send(channel, payload)
}

function receiveCaptionAction(event, action) {
  if (!isTrustedMainFrame(event)) return
  const window = mainWindow
  const contents = window.webContents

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
  const mainSource = (frame) => {
    if (!frame || frame !== contents.mainFrame || frame.origin !== origin) return
    const url = parsedUrl(frame.url)
    if (workbenchUrl(url, origin)) return url
  }
  const openLinkExternally = (target, source, allowMail) => {
    const draft = allowMail && mhsMailDraft(target, source)
    if (draft) void shell.openExternal(draft).catch(() => undefined)
    else openExternal(target)
  }
  const navigate = (event, allowMail) => {
    const target = parsedUrl(event.url)
    if (workbenchUrl(target, origin)) return
    event.preventDefault()
    const source = mainSource(event.initiator)
    if (source) openLinkExternally(target, source, allowMail)
  }
  contents.on('will-navigate', (event) => navigate(event, true))
  contents.on('will-redirect', (event) => {
    if (event.isMainFrame) navigate(event, false)
  })
  contents.on('will-attach-webview', (event) => event.preventDefault())
  // WindowOpenHandler exposes a referrer, but does not identify the initiating frame.
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.ipc.on(OPEN_LINK_CHANNEL, (event, requested) => {
    if (event.sender !== contents || typeof requested !== 'string') return
    const source = mainSource(event.senderFrame)
    if (!source) return
    const url = parsedUrl(requested)
    if (workbenchUrl(url, origin)) void contents.loadURL(url.href).catch(() => undefined)
    else openLinkExternally(url, source, true)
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

function startupInterrupted() {
  return shuttingDown || startupCancelled
}

function showStartupFeedback() {
  if (startupInterrupted() || startupFailed) return
  const window = createStartupFeedback(app.getLocale())
  if (!window || window.isDestroyed()) return
  startupFeedbackWindow = window
  window.once('close', () => {
    startupCancelled = true
  })
  window.once('closed', () => {
    startupFeedbackWindow = undefined
    if (startupCancelled && !shuttingDown) app.quit()
  })
}

function dismissStartupFeedback() {
  clearTimeout(startupFeedbackTimer)
  // destroy() bypasses the native close event used to cancel startup.
  if (startupFeedbackWindow && !startupFeedbackWindow.isDestroyed()) startupFeedbackWindow.destroy()
}

function fail(error) {
  if (startupInterrupted() || startupFailed) return
  startupFailed = true
  dismissStartupFeedback()
  if (!app.isPackaged) process.stderr.write(`${error.message}\n`)
  const title = app.getLocale().startsWith('zh')
    ? 'Agnes Harness 无法运行'
    : 'Agnes Harness could not continue'
  dialog.showErrorBox(title, error.message)
  if (quitHandlerInstalled) app.quit()
  else app.exit(1)
}

function focusWorkbench() {
  if (startupInterrupted() || startupFailed || !windowConfig) return
  if (mainWindow) {
    if (!mainWindowReady) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    if (mainWindow.isVisible()) mainWindow.focus()
    return
  }

  const { url, origin, cloudFrameOrigin, icon, portFile, port } = windowConfig
  const window = new BrowserWindow({
    title: APP_NAME,
    width: 1280,
    height: macOS ? 880 : 850,
    minWidth: macOS ? 900 : 760,
    minHeight: macOS ? 600 : 540,
    titleBarStyle: 'hidden',
    ...(macOS
      ? { trafficLightPosition: { x: 18, y: 24 } }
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
  installMhsPresentation(window.webContents, origin)
  const captionReady = installCaption(window, origin)
  window.once('closed', () => {
    mainWindow = undefined
    mainWindowReady = false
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
      if (window.isDestroyed() || startupInterrupted()) return
      if (responseSucceeded && workbenchUrl(parsedUrl(window.webContents.getURL()), origin)) {
        await rememberPort(portFile, port)
      }
      if (window.isDestroyed() || startupInterrupted()) return
      mainWindowReady = true
      window.show()
      initialStartup = false
      dismissStartupFeedback()
      if (pendingNavigateDiagnostics) {
        pendingNavigateDiagnostics = false
        sendToTrustedWorkbench(UPDATER_CHANNELS.navigateDiagnostics)
      }
    })
    .catch((error) => {
      if (!window.isDestroyed()) fail(error)
    })
}

function showAboutDialog() {
  const zh = app.getLocale().startsWith('zh')
  const version = runtimeInfo?.version ?? app.getVersion()
  const shortCommit = runtimeInfo?.commit ? runtimeInfo.commit.slice(0, 7) : null
  const platformLabel = runtimeInfo ? `${runtimeInfo.platform}-${runtimeInfo.arch}` : 'unknown'
  const detailLines = [
    `${zh ? '版本' : 'Version'}: v${version}${shortCommit ? ` (${shortCommit})` : ''}`,
    `Electron: ${process.versions.electron}`,
    `Node.js: ${process.versions.node}`,
    `${zh ? '平台' : 'Platform'}: ${platformLabel}`,
  ]
  void dialog.showMessageBox(mainWindow ?? undefined, {
    type: 'info',
    title: zh ? `关于 ${APP_NAME}` : `About ${APP_NAME}`,
    message: APP_NAME,
    detail: detailLines.join('\n'),
    buttons: [zh ? '确定' : 'OK'],
  })
}

function navigateToDiagnostics() {
  const hadVisibleWindow = Boolean(
    mainWindow && mainWindowReady && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading(),
  )
  focusWorkbench()
  if (hadVisibleWindow) {
    pendingNavigateDiagnostics = false
    sendToTrustedWorkbench(UPDATER_CHANNELS.navigateDiagnostics)
  } else {
    pendingNavigateDiagnostics = true
  }
}

function openDiagnosticsAndCheckUpdates() {
  navigateToDiagnostics()
  void updater?.checkForUpdates()
}

function triggerMenuInstallUpdate() {
  if (!updater) return
  void updater.installAndRestart().then((next) => {
    if (
      next?.state?.kind === 'blocked-busy' ||
      next?.state?.kind === 'manual-required' ||
      next?.state?.kind === 'error'
    ) {
      navigateToDiagnostics()
    }
  })
}

function buildUpdateMenuItem(zh, readyVersion) {
  if (readyVersion) {
    return {
      label: zh ? `安装更新并重启 (v${readyVersion})` : `Install Update and Restart (v${readyVersion})`,
      click: triggerMenuInstallUpdate,
    }
  }
  return {
    label: zh ? '检查更新…' : 'Check for Updates…',
    click: openDiagnosticsAndCheckUpdates,
  }
}

function installMenu(readyVersion = null) {
  const zh = app.getLocale().startsWith('zh')
  const updateItem = buildUpdateMenuItem(zh, readyVersion)
  const aboutItem = {
    label: zh ? `关于 ${APP_NAME}` : `About ${APP_NAME}`,
    click: showAboutDialog,
  }
  const macAppMenu = {
    label: APP_NAME,
    submenu: [
      aboutItem,
      updateItem,
      { type: 'separator' },
      { role: 'services', label: zh ? '服务' : 'Services' },
      { type: 'separator' },
      { role: 'hide', label: zh ? `隐藏 ${APP_NAME}` : `Hide ${APP_NAME}` },
      { role: 'hideOthers', label: zh ? '隐藏其他' : 'Hide Others' },
      { role: 'unhide', label: zh ? '全部显示' : 'Show All' },
      { type: 'separator' },
      { role: 'quit', label: zh ? `退出 ${APP_NAME}` : `Quit ${APP_NAME}` },
    ],
  }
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
      ...(macOS ? [] : [updateItem, { type: 'separator' }, aboutItem]),
    ],
  }
  const template = [
    ...(macOS ? [macAppMenu] : [file]),
    edit,
    view,
    ...(macOS ? [{ role: 'windowMenu' }] : []),
    help,
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
  lastMenuReadyVersion = readyVersion
  if (!menuInstalled) {
    menuInstalled = true
    ipcMain.on(CAPTION_CHANNEL, receiveCaptionAction)
  }
}

function installUpdaterIpc() {
  if (updaterIpcInstalled) return
  updaterIpcInstalled = true
  const guard = (handler) => (event) => {
    if (!isTrustedMainFrame(event)) {
      throw new Error('Untrusted updater IPC caller')
    }
    if (!updater) {
      throw new Error('Desktop updater is not initialized')
    }
    return handler(updater)
  }
  ipcMain.handle(
    UPDATER_CHANNELS.getState,
    guard((controller) => controller.getState()),
  )
  ipcMain.handle(
    UPDATER_CHANNELS.check,
    guard((controller) => controller.checkForUpdates()),
  )
  ipcMain.handle(
    UPDATER_CHANNELS.cancel,
    guard((controller) => controller.cancelDownload()),
  )
  ipcMain.handle(
    UPDATER_CHANNELS.install,
    guard((controller) => controller.installAndRestart()),
  )
  ipcMain.handle(
    UPDATER_CHANNELS.openManual,
    guard((controller) => controller.openManualInstaller()),
  )
  ipcMain.handle(
    UPDATER_CHANNELS.openRelease,
    guard((controller) => controller.openReleasePage()),
  )
}

function setMacDockIcon(iconPath) {
  const icon = nativeImage.createFromPath(iconPath)
  if (icon.isEmpty()) return

  // The Web favicon fills its canvas. Give the Dock a transparent margin without changing
  // that asset or the window icon used on Windows.
  const { width, height } = icon.getSize()
  const inset = Math.round(Math.max(width, height) / 16)
  const canvasWidth = width + 2 * inset
  const canvasHeight = height + 2 * inset
  const bitmap = icon.toBitmap()
  const stride = width * 4
  const padded = Buffer.alloc(canvasWidth * canvasHeight * 4)
  for (let row = 0; row < height; row++) {
    const destination = ((row + inset) * canvasWidth + inset) * 4
    bitmap.copy(padded, destination, row * stride, (row + 1) * stride)
  }
  app.dock?.setIcon(nativeImage.createFromBitmap(padded, { width: canvasWidth, height: canvasHeight }))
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
    if (!win.isVisible() || win.isMinimized() || !win.isFocused()) {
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
    if (reason === 'app' && strong) terms.push('persistent')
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

function installComputerAccess(paths, origin, transport) {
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
  void controller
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
    controller.dispose()
    close()
  })
  ipcMain.handle('agh:control:settings', async (event, action, value) => {
    if (
      !local(event) ||
      typeof action !== 'string' ||
      (action === 'animation' || action === 'systemInput'
        ? typeof value !== 'boolean'
        : value !== undefined && typeof value !== 'string')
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
  if (startupInterrupted()) return
  const userData = app.getPath('userData')
  const paths = workbenchPaths({
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    userData,
    packaged: app.isPackaged,
  })
  runtimeInfo = readDesktopRuntimeInfo(paths)
  const port = workbenchPort(process.env, paths.portFile)
  installMenu()
  installUpdaterIpc()
  startupFeedbackTimer = setTimeout(showStartupFeedback, STARTUP_FEEDBACK_DELAY_MS)
  await prepareWorkbench(paths, port)
  if (startupInterrupted()) return

  if (macOS) setMacDockIcon(paths.icon)
  const locale = app.getLocale().startsWith('zh') ? 'zh-CN' : 'en'
  const bindWorkbench = (instance) => {
    workbench = instance
    void instance.ready.then(
      () =>
        instance.ended.then(({ code, signal }) => {
          if (installingUpdate || workbench !== instance) return
          fail(new Error(`The local Harness runtime stopped (${code ?? signal ?? 'unknown'})`))
        }),
      () => {},
    )
  }
  bindWorkbench(startWorkbench(paths, port, locale))
  let readyResult
  try {
    readyResult = await workbench.ready
  } catch (error) {
    if (!isDesktopRuntimeMismatchError(error) || startupInterrupted()) throw error
    const failedWorkbench = workbench
    await failedWorkbench?.stop()
    if (workbench === failedWorkbench) workbench = undefined
    if (startupInterrupted()) return
    const recovery = await recoverDesktopRuntimeMismatch({
      locale,
      showMessageBox: (options) => dialog.showMessageBox(options),
      stopDaemon: () => stopDesktopDaemon(paths),
      startWorkbench: () => {
        const next = startWorkbench(paths, port, locale)
        bindWorkbench(next)
        return next
      },
      dismissFeedback: dismissStartupFeedback,
      onConfirm: () => {
        clearTimeout(startupFeedbackTimer)
        startupFeedbackTimer = setTimeout(showStartupFeedback, STARTUP_FEEDBACK_DELAY_MS)
      },
      isInterrupted: startupInterrupted,
    })
    if (recovery.kind === 'cancelled') {
      dismissStartupFeedback()
      if (!shuttingDown) {
        shuttingDown = true
        canQuit = true
        app.quit()
      }
      return
    }
    if (recovery.kind === 'failed') throw recovery.error
    readyResult = recovery.readyResult
  }
  if (startupInterrupted()) return
  const { url, cloudFrameOrigin } = readyResult

  const launchUrl = new URL(url)
  launchUrl.searchParams.set('desktop', '1')
  windowConfig = {
    url: launchUrl.href,
    origin: launchUrl.origin,
    cloudFrameOrigin: isolatedCloudOrigin(cloudFrameOrigin, launchUrl.origin),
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
    installComputerAccess(paths, launchUrl.origin, transport)
  }

  const recoverWorkbench = async () => {
    try {
      const restarted = startWorkbench(paths, port, locale)
      bindWorkbench(restarted)
      await restarted.ready
      installingUpdate = false
    } catch (error) {
      installingUpdate = false
      fail(
        error instanceof Error
          ? error
          : new Error('Could not restore the local Harness workbench after update interruption'),
      )
    }
  }

  updater = createUpdaterController({
    runtimeInfo,
    userData,
    env: process.env,
    checkActiveTasks: () =>
      workbench
        ? workbench.checkActiveTasks()
        : Promise.resolve({ ok: false, reason: 'workbench-unavailable' }),
    checkDaemonStatus: () => checkDesktopDaemonStatus(paths),
    stopWorkbenchAndDaemon: async () => {
      installingUpdate = true
      await workbench?.stop()
      const outcome = await stopDesktopDaemon(paths)
      if (!outcome.ok) {
        await recoverWorkbench()
      }
      return outcome
    },
    recoverWorkbench,
    quitApp: () => {
      shuttingDown = true
      canQuit = true
      app.quit()
    },
    openPath: async (filePath) => {
      await shell.openPath(filePath)
    },
    openExternal: (targetUrl) => openExternal(parsedUrl(targetUrl)),
    macAppBundlePath: () => (macOS ? resolveMacAppBundlePath(app.getPath('exe')) : null),
  })
  updater.subscribe((next) => {
    sendToTrustedWorkbench(UPDATER_CHANNELS.state, next)
    const readyVersion =
      next.state.kind === 'ready' || next.state.kind === 'blocked-busy' ? next.state.targetVersion : null
    if (readyVersion !== lastMenuReadyVersion) {
      installMenu(readyVersion)
    }
  })

  if (shuttingDown) return
  focusWorkbench()
  void updater.start()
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
    if (!macOS && !initialStartup && !shuttingDown) app.quit()
  })
  app.on('before-quit', (event) => {
    if (canQuit) return
    event.preventDefault()
    if (shuttingDown) return
    shuttingDown = true
    dismissStartupFeedback()
    updater?.dispose()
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
