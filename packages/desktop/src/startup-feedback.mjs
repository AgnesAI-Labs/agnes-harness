import { fileURLToPath } from 'node:url'
import { BrowserWindow } from 'electron'

const assets = new URL('./startup-feedback/', import.meta.url)
const brand = new URL('brand.png', assets)
const stylesheet = new URL('feedback.css', assets)
const prevent = (event) => event.preventDefault()

export function createStartupFeedback(locale) {
  const page = new URL(locale.startsWith('zh') ? 'zh-CN.html' : 'en.html', assets)
  let window
  const discard = () => {
    if (window && !window.isDestroyed()) window.destroy()
  }
  try {
    window = new BrowserWindow({
      title: 'Agnes Harness',
      icon: fileURLToPath(brand),
      width: 360,
      height: 132,
      useContentSize: true,
      show: false,
      autoHideMenuBar: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      webPreferences: {
        partition: 'agnes-harness-startup-feedback',
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        javascript: false,
        webviewTag: false,
        devTools: false,
        focusOnNavigation: false,
        spellcheck: false,
      },
    })
    const contents = window.webContents
    const session = contents.session
    const requests = new Map([
      [page.href, 'mainFrame'],
      [stylesheet.href, 'stylesheet'],
      [brand.href, 'image'],
    ])
    session.webRequest.onBeforeRequest(({ url, resourceType }, reply) => {
      reply({ cancel: !requests.has(url) || requests.get(url) !== resourceType })
    })
    session.setPermissionCheckHandler(() => false)
    session.setPermissionRequestHandler((_sender, _permission, reply) => reply(false))
    session.on('will-download', prevent)
    contents.on('will-frame-navigate', prevent)
    contents.on('will-redirect', prevent)
    contents.on('will-attach-webview', prevent)
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.once('render-process-gone', discard)

    const painted = new Promise((resolve) => window.once('ready-to-show', resolve))
    void Promise.all([window.loadURL(page.href), painted])
      .then(() => {
        if (!window.isDestroyed()) window.showInactive()
      })
      .catch(discard)
    return window
  } catch {
    // A problem with the optional feedback window must leave startup running.
    discard()
  }
}
