const { contextBridge, ipcRenderer } = require('electron')

const channel = 'agh:desktop:caption'
const mac = process.platform === 'darwin' // guards-allow-platform: macOS uses system menus and traffic lights.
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
    if (event.origin !== origin || event.data !== 'agh:mhs-presentation-ready') return
    const frame = document.querySelector(selector)
    if (!frame || event.source !== frame.contentWindow) return
    sendColors(frame)
    reveal(frame)
  })

  function sendColors(frame) {
    // Custom properties do not cross the iframe boundary. Share only presentation colors.
    const style = window.getComputedStyle(document.documentElement)
    const colors = {}
    for (const role of [
      'mhs-navigation',
      'mhs-outline',
      'mhs-control-icon',
      'mhs-indicator',
      'bg-subtle',
      'bg-page',
      'bg-surface',
      'icon-secondary',
      'line-primary',
      'text-primary',
      'text-secondary',
      'text-inverse',
    ]) {
      const name = `--agnes-${role}`
      colors[name] = style.getPropertyValue(name).trim()
    }
    frame.contentWindow.postMessage({ type: 'agh:mhs-colors', colors }, origin)
  }

  // Electron preload can run before the HTML parser creates the root element.
  function observeTheme() {
    new MutationObserver(() => {
      const frame = document.querySelector(selector)
      if (frame?.hasAttribute(readyAttribute)) sendColors(frame)
    }).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-agnes-palette'],
    })
  }
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', observeTheme, { once: true })
  else observeTheme()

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

if (process.isMainFrame && location.origin === trustedOrigin) {
  if (mac) contextBridge.exposeInMainWorld('agnesMacDesktop', true)
  installMhsReveal()
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', mountCaption, { once: true })
  else mountCaption()
}
