const { contextBridge, ipcRenderer } = require('electron')

const channel = 'agh:desktop:caption'
const mac = process.platform === 'darwin' // guards-allow-platform: macOS uses system menus and traffic lights.
const updaterChannels = {
  getState: 'agh:desktop:updater:get-state',
  checkForUpdates: 'agh:desktop:updater:check',
  cancelDownload: 'agh:desktop:updater:cancel',
  installAndRestart: 'agh:desktop:updater:install',
  openManualInstaller: 'agh:desktop:updater:open-manual',
  openReleasePage: 'agh:desktop:updater:open-release',
  state: 'agh:desktop:updater:state',
  navigateDiagnostics: 'agh:desktop:updater:navigate-diagnostics',
}
const originArgument = '--agh-desktop-origin='
const trustedOrigin = process.argv
  .find((argument) => argument.startsWith(originArgument))
  ?.slice(originArgument.length)
const labels = {
  en: {
    caption: 'Window navigation',
    back: 'Back',
    forward: 'Forward',
    file: 'File',
    edit: 'Edit',
    view: 'View',
    help: 'Help',
  },
  zh: {
    caption: '窗口导航',
    back: '后退',
    forward: '前进',
    file: '文件',
    edit: '编辑',
    view: '视图',
    help: '帮助',
  },
}

function historyIcon(direction) {
  const namespace = 'http://www.w3.org/2000/svg'
  const icon = document.createElementNS(namespace, 'svg')
  icon.setAttribute('width', '16')
  icon.setAttribute('height', '16')
  icon.setAttribute('viewBox', '0 0 16 16')
  icon.setAttribute('fill', 'none')
  icon.setAttribute('aria-hidden', 'true')

  const arrow = document.createElementNS(namespace, 'path')
  arrow.setAttribute('d', direction === 'back' ? 'M7 4 3 8l4 4M3 8h10' : 'M9 4l4 4-4 4M3 8h10')
  arrow.setAttribute('stroke', 'currentColor')
  arrow.setAttribute('stroke-width', '1.5')
  arrow.setAttribute('stroke-linecap', 'round')
  arrow.setAttribute('stroke-linejoin', 'round')
  icon.append(arrow)
  return icon
}

function mountCaption() {
  if (document.getElementById('agh-desktop-chrome')) return
  const root = document.documentElement
  const header = document.createElement('header')
  header.id = 'agh-desktop-chrome'
  const caption = document.createElement('div')
  caption.className = 'agh-desktop-caption'
  const mark = document.createElement('img')
  mark.className = 'agh-desktop-mark'
  mark.src = '/brand-mark.png'
  mark.width = 16
  mark.height = 16
  mark.alt = ''
  mark.draggable = false
  caption.append(mark)

  const navigation = window.navigation
  function canTraverse(direction) {
    const back = direction === 'back'
    if (!navigation?.currentEntry || !(back ? navigation.canGoBack : navigation.canGoForward)) return false
    const entry = navigation.entries()[navigation.currentEntry.index + (back ? -1 : 1)]
    if (!entry?.url) return false
    const target = new URL(entry.url)
    return (
      target.protocol === 'http:' && target.origin === trustedOrigin && !target.username && !target.password
    )
  }

  const historyButtons = ['back', 'forward'].map((direction) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'agh-desktop-history'
    button.dataset.direction = direction
    button.append(historyIcon(direction))
    button.addEventListener('click', (event) => {
      if (event.isTrusted && canTraverse(direction)) void navigation[direction]().finished.catch(() => {})
    })
    caption.append(button)
    return button
  })

  const menuNames = mac ? [] : ['file', 'edit', 'view', 'help']
  const menuButtons = menuNames.map((name) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'agh-desktop-menu'
    button.dataset.menu = name
    button.setAttribute('aria-haspopup', 'menu')
    button.addEventListener('click', (event) => {
      if (!event.isTrusted) return
      const { left: x, bottom: y } = button.getBoundingClientRect()
      ipcRenderer.send(channel, { type: 'menu', name, x, y })
    })
    caption.append(button)
    return button
  })

  let activeLabels
  let activeColor
  function updateAppearance() {
    const nextLabels = /^zh\b/i.test(root.lang) ? labels.zh : labels.en
    if (nextLabels !== activeLabels) {
      activeLabels = nextLabels
      header.setAttribute('aria-label', activeLabels.caption)
      for (const button of historyButtons) {
        button.title = activeLabels[button.dataset.direction]
        button.setAttribute('aria-label', button.title)
      }
      for (const button of menuButtons) button.textContent = activeLabels[button.dataset.menu]
    }
    const color = getComputedStyle(root).getPropertyValue('--agnes-text-primary').trim()
    if (!mac && color && color !== activeColor) {
      activeColor = color
      ipcRenderer.send(channel, { type: 'theme', color })
    }
  }

  function updateHistory() {
    for (const button of historyButtons) button.disabled = !canTraverse(button.dataset.direction)
  }

  header.append(caption)
  root.dataset.aghDesktopChrome = mac ? 'mac' : 'overlay'
  document.body.prepend(header)
  ipcRenderer.on(channel, (_event, action) => {
    if (action?.type === 'fullscreen' && typeof action.active === 'boolean') header.hidden = action.active
  })
  navigation?.addEventListener('currententrychange', updateHistory)
  new MutationObserver(updateAppearance).observe(root, {
    attributes: true,
    attributeFilter: ['lang', 'data-theme', 'class'],
  })
  updateAppearance()
  updateHistory()
}

function installMhsReveal() {
  const origin = 'https://agh.agnes-ai.cn'
  const selector =
    '#main-content .mhs-embed-page > iframe[name="agnes-harness-mhs"][src^="https://agh.agnes-ai.cn/"]'
  const readyAttribute = 'data-agh-mhs-ready'

  const pending = new WeakMap()

  function reveal(frame) {
    window.clearTimeout(pending.get(frame))
    pending.delete(frame)
    if (frame.isConnected && frame.matches(selector)) frame.setAttribute(readyAttribute, '')
  }

  window.addEventListener('message', (event) => {
    if (event.origin !== origin) return
    const frame = document.querySelector(selector)
    if (!frame || event.source !== frame.contentWindow) return
    if (event.data === 'agh:mhs-colors-applied') reveal(frame)
    if (event.data !== 'agh:mhs-presentation-ready') return
    // Astro uses a fixed light canvas even when the workbench is dark.
    const colors = {
      '--agnes-mhs-navigation': '#424656',
      '--agnes-mhs-outline': '#e2e4ed',
      '--agnes-mhs-control-icon': '#686f84',
      '--agnes-mhs-indicator': '#000',
      '--agnes-bg-subtle': '#f3f3f1',
      '--agnes-bg-page': '#fff',
      '--agnes-bg-surface': '#fff',
      '--agnes-icon-secondary': '#4b4f58',
      '--agnes-line-primary': '#e4e4e0',
      '--agnes-text-primary': '#1b1d22',
      '--agnes-text-secondary': '#4b4f58',
      '--agnes-text-inverse': '#fff',
    }
    frame.contentWindow.postMessage({ type: 'agh:mhs-colors', colors }, origin)
  })

  window.addEventListener(
    'load',
    (event) => {
      const frame = event.target
      if (!(frame instanceof HTMLIFrameElement) || !frame.matches(selector)) return
      // Fail open if the site could not load its expected markup or the injection failed.
      if (frame.hasAttribute(readyAttribute)) return
      window.clearTimeout(pending.get(frame))
      pending.set(
        frame,
        window.setTimeout(() => reveal(frame), 750),
      )
    },
    true,
  )
}

function installDesktopLinks() {
  const send = (href) => ipcRenderer.send('agh:desktop:open-link', href)
  const follow = (event) => {
    if (!event.isTrusted || event.defaultPrevented || event.altKey) return
    const middle = event.type === 'auxclick' && event.button === 1
    if (!middle && (event.type !== 'click' || event.button !== 0)) return
    const link = event
      .composedPath()
      .find((node) => node instanceof HTMLAnchorElement && node.hasAttribute('href'))
    if (!link || link.hasAttribute('download')) return
    if (
      !middle &&
      link.target.toLowerCase() !== '_blank' &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    )
      return
    event.preventDefault()
    send(link.href)
  }
  window.addEventListener('click', follow)
  window.addEventListener('auxclick', follow)

  // Link buttons can use this dedicated bridge from a user gesture.
  contextBridge.exposeInMainWorld('agnesDesktopOpenLink', (href) => {
    if (typeof href !== 'string' || !window.navigator.userActivation?.isActive) return
    const target = URL.parse(href, document.baseURI)
    if (target) send(target.href)
  })
}

if (process.isMainFrame && location.origin === trustedOrigin) {
  if (mac) contextBridge.exposeInMainWorld('agnesMacDesktop', true)
  installDesktopLinks()
  installMhsReveal()
  contextBridge.exposeInMainWorld(
    'aghDesktopUpdater',
    Object.freeze({
      getState: () => ipcRenderer.invoke(updaterChannels.getState),
      checkForUpdates: () => ipcRenderer.invoke(updaterChannels.checkForUpdates),
      cancelDownload: () => ipcRenderer.invoke(updaterChannels.cancelDownload),
      installAndRestart: () => ipcRenderer.invoke(updaterChannels.installAndRestart),
      openManualInstaller: () => ipcRenderer.invoke(updaterChannels.openManualInstaller),
      openReleasePage: () => ipcRenderer.invoke(updaterChannels.openReleasePage),
      subscribe: (listener) => {
        if (typeof listener !== 'function') return () => {}
        const wrapped = (_event, snapshot) => listener(snapshot)
        ipcRenderer.on(updaterChannels.state, wrapped)
        return () => {
          ipcRenderer.removeListener(updaterChannels.state, wrapped)
        }
      },
      onNavigateDiagnostics: (listener) => {
        if (typeof listener !== 'function') return () => {}
        const wrapped = () => listener()
        ipcRenderer.on(updaterChannels.navigateDiagnostics, wrapped)
        return () => {
          ipcRenderer.removeListener(updaterChannels.navigateDiagnostics, wrapped)
        }
      },
    }),
  )
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', mountCaption, { once: true })
  else mountCaption()
}
