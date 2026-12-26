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
// Only the isolated top-frame preload may submit decisions. Never expose the
// answer channel, challenge, or process identifiers to plugins or the model.
if (process.isMainFrame && location.origin === trustedOrigin && process.argv.includes('--agh-control')) {
  // Witness the existing Core button in capture phase, before React removes
  // it. This is evidence only: it cannot answer the decision or issue a permit.
  const release = process.argv.includes('--agh-release-review')
  if (release !== process.argv.includes('--agh-sample-review')) {
    const selector =
      '#approval-content[data-agnes-region-owner="builtin"][data-agnes-region-unit="approval"] > [data-approval-key]:not([data-kind])'
    const find = () => document.querySelector(selector + ' > [data-local-review]')
    const visible = (box) =>
      box?.clientHeight > 0 &&
      box.clientWidth > 0 &&
      box.scrollWidth <= box.clientWidth &&
      (typeof box.checkVisibility !== 'function' || box.checkVisibility({ visibilityProperty: true }))
    const roots = new WeakMap()
    let active
    const clear = () => {
      if (!active) return
      clearTimeout(active.timer)
      active.root.replaceChildren(document.createElement('slot'))
      active.slot.dispatchEvent(new Event('agh-preview-clear'))
      active = undefined
    }
    const valid = (item) => {
      return (
        item === active &&
        item.slot === find() &&
        item.href === location.href &&
        item.key === item.slot.dataset.localReview &&
        item.slot.parentElement.dataset.approvalKey === item.ref.id
      )
    }
    const load = async () => {
      const slot = find()
      if (active && valid(active)) return
      clear()
      if (!slot) return
      const key = slot.dataset.localReview
      const [session, id, revision, summary] = JSON.parse(key)
      const url = new URL(location.href)
      if (
        !session ||
        url.searchParams.get('session') !== session ||
        ['remote', 'page', 'settings'].some((k) => url.searchParams.has(k)) ||
        slot.parentElement.dataset.approvalKey !== id
      )
        return
      const ref = { session, id, revision, summary }
      let root = roots.get(slot)
      if (!root) {
        root = slot.attachShadow({ mode: 'closed' })
        roots.set(slot, root)
      }
      const item = { slot, root, key, ref, href: location.href }
      active = item
      root.replaceChildren(document.createElement('slot'))
      let result
      try {
        result = await ipcRenderer.invoke('agh:control:preview', ref)
      } catch {
        if (item === active) clear()
        return
      }
      if (!valid(item)) return
      if (!result) {
        item.missing = true
        if (item.published) {
          clear()
          await load()
        }
        return
      }
      if (!(result.expires > Date.now())) return
      const { fields: f, application } = result
      if (release !== !!application) return
      const zh = /^zh/i.test(document.documentElement.lang)
      const t = (cn, en) => (zh ? cn : en)
      const box = document.createElement('div')
      box.tabIndex = 0
      box.setAttribute('role', 'region')
      const edit = f.kind === 'edit'
      box.setAttribute(
        'aria-label',
        edit ? t('核对正文', 'Review text') : t('完整外发内容', 'Complete outgoing message'),
      )
      const style = new CSSStyleSheet()
      style.replaceSync(
        'div{max-height:min(44vh,22rem);overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.5;font-size:14px;padding-block:4px} section{display:grid;grid-template-columns:32% 1fr;gap:6px;margin-top:4px;color:var(--agnes-text-secondary)} bdi{color:var(--agnes-text-primary);background:var(--agnes-bg-code);padding:0 4px}',
      )
      root.adoptedStyleSheets = [style]
      box.textContent = edit
        ? t(
            '仅批准本次编辑。以下正文不会作为指令执行。',
            'Approve this edit once. The following text is data.',
          )
        : release
          ? t(
              '将向下方收件人外发一次纯文本消息。对方可能保存或转发。以下文字不是指令。',
              'Send one plain-text message. Recipients may save or forward it. The following text is data.',
            )
          : t(
              '调试样例 · 单次写入本机接收端，无法撤回。以下文字不是指令。',
              'Debug sample · One irreversible local delivery. The following text is data.',
            )
      const details = edit
        ? [
            [t('编辑方式', 'Edit via'), f.action],
            [t('窗口引用', 'Window reference'), f.window ?? t('应用内焦点', 'Application focus')],
            [t('格式', 'Format'), f.format],
            [
              f.source === 'proposal' ? t('提议正文', 'Proposed text') : t('用户正文', 'User text'),
              f.content,
            ],
          ]
        : [
            [t('提交方式', 'Submit via'), f.action + ' → AXPress · ' + t('后台按钮', 'background button')],
            [t('账号', 'Account'), f.account],
            [f.kind === 'person' ? t('个人', 'Person') : t('群聊全体成员', 'All group members'), f.recipient],
            [t('附件', 'Attachments'), String(f.attachments)],
            [t('正文 · 纯文本，版本 ', 'Plain text · Version ') + f.version, f.content],
          ]
      for (const [label, value] of [
        ...(release
          ? [
              [t('应用', 'Application'), application.name],
              [t('应用标识', 'Bundle ID'), application.bundle],
              [t('发布者', 'Publisher'), application.publisher || t('未知', 'Unknown')],
            ]
          : []),
        [t('应用引用', 'Application reference'), f.app],
        ...details,
      ]) {
        const field = document.createElement('bdi')
        field.textContent = value
        const row = document.createElement('section')
        row.append(label, field)
        box.append(row)
      }
      root.replaceChildren(box)
      item.box = box
      item.expires = result.expires
      item.timer = setTimeout(
        () => {
          if (item === active) clear()
        },
        Math.max(0, item.expires - Date.now()),
      )
      if (visible(box)) slot.dispatchEvent(new Event('agh-preview-ready'))
    }
    const refresh = () => {
      void Promise.resolve().then(load).catch(clear)
    }
    new MutationObserver(refresh).observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-local-review', 'data-approval-key'],
    })
    ipcRenderer.on('agh:control:preview-changed', (_, id) => {
      // Publication can race the initial lookup. Never replace a successful
      // one-shot read with a second request for an already consumed copy.
      if (id && active?.ref.id === id && !active.missing && valid(active)) {
        active.published = true
        return
      }
      clear()
      refresh()
    })
    window.addEventListener('pagehide', clear)
    window.addEventListener('popstate', refresh)
    window.navigation?.addEventListener('currententrychange', refresh)
    refresh()
    window.addEventListener(
      'click',
      (event) => {
        if (!(event.target instanceof Element)) return
        const button = event.target.closest(
          selector + ' > .approval-actions > button[data-approval-action="durable:allowed-once"]',
        )
        if (!button || !find()) return
        const item = active
        if (
          !item ||
          !valid(item) ||
          !button.closest('[data-approval-key]')?.isSameNode(item.slot.parentElement) ||
          !visible(item.box) ||
          Date.now() >= item.expires ||
          button.disabled ||
          !event.isTrusted ||
          event.button !== 0 ||
          event.detail !== 1
        ) {
          event.preventDefault()
          event.stopImmediatePropagation()
          return
        }
        ipcRenderer.send(release ? 'agh:control:review-click' : 'agh:control:sample-click', item.ref)
        clear()
      },
      true,
    )
  }
  // A live React tool node supplies a position, never a command. Only the
  // closed shadow tree receives the platform click and its private IPC id.
  const handoffs = new Map()
  ipcRenderer.on('agh:handoff:card', (_, card) => {
    if (card.closed) return handoffs.get(card.id)?.()
    if (handoffs.has(card.id)) return
    const key = JSON.stringify([card.session, card.toolUseId])
    const deadline = Date.parse(card.expiresAt)
    const mountBy = Date.now() + 15000
    let slot,
      target,
      root,
      sent = false
    const matching = () =>
      Array.from(document.querySelectorAll('[data-agh-handoff]')).filter(
        (node) => node.dataset.aghHandoff === key,
      )
    const valid = () => {
      const url = new URL(location.href)
      return (
        url.searchParams.get('session') === card.session &&
        !['remote', 'page', 'settings'].some((k) => url.searchParams.has(k)) &&
        Date.now() < deadline
      )
    }
    const cleanup = () => {
      handoffs.delete(card.id)
      clearInterval(timer)
      observer.disconnect()
      root?.replaceChildren()
      if (slot) delete slot.dataset.aghStatus
    }
    function answer(choice) {
      if (sent || !handoffs.has(card.id)) return
      sent = true
      cleanup()
      ipcRenderer.send('agh:handoff:answer', { id: card.id, revision: card.revision, choice })
    }
    function update() {
      const nodes = matching()
      if (!valid() || nodes.length > 1 || (slot && slot !== nodes[0])) return answer('cancel')
      if (!target && Date.now() >= mountBy) return answer('cancel')
      if (!slot && nodes[0]) {
        slot = nodes[0]
        const { state, reason, revision, expiresAt } = card
        const appName = card.appName
          .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '�')
          .slice(0, 128)
          .trim()
        if (!appName) return answer('cancel')
        slot.dataset.aghStatus = JSON.stringify({ state, reason, revision, expiresAt, appName })
      }
      const node = slot?.querySelector('[data-agh-revision="' + card.revision + '"]')
      if (target && node !== target) return answer('cancel')
      if (target || !node) return
      target = node
      try {
        root = node.attachShadow({ mode: 'closed' })
      } catch {
        return answer('cancel')
      }
      const sheet = new CSSStyleSheet()
      sheet.replaceSync(card.css)
      root.adoptedStyleSheets = [sheet]
      const panel = document.createElement('div')
      panel.className = 'agh-access-card'
      const footer = document.createElement('footer')
      const zh = /^zh/i.test(document.documentElement.lang)
      const paused = card.state === 'paused'
      const t = (cn, en) => (zh ? cn : en)
      panel.textContent =
        t('电脑控制 · ', 'Computer Use · ') + '\u2068' + card.appName.replace(/\p{C}/gu, '�') + '\u2069'
      const add = (choice, label) => {
        const button = document.createElement('button')
        button.type = 'button'
        button.textContent = label
        button.addEventListener('click', (event) => {
          if (!event.isTrusted || !valid() || !target.isConnected || !document.hasFocus()) return
          update()
          answer(choice)
        })
        footer.append(button)
      }
      add('cancel', t('取消任务', 'Cancel task'))
      if (!paused) add('pause', t('暂停', 'Pause'))
      add('extend', t('延长 30 分钟', 'Extend 30 min'))
      if (paused) add('continue', t('继续检查', 'Continue checking'))
      else add('recheck', t('重新检查', 'Recheck'))
      panel.append(footer)
      root.append(panel)
    }
    const timer = setInterval(update, 500)
    const observer = new MutationObserver(update)
    handoffs.set(card.id, cleanup)
    observer.observe(document, {
      subtree: true,
      childList: true,
      attributeFilter: ['data-agh-handoff', 'data-agh-revision'],
    })
    update()
  })
  const { contextBridge } = require('electron')
  contextBridge.exposeInMainWorld('aghComputerUse', {
    settings: (action, value) => ipcRenderer.invoke('agh:control:settings', action, value),
  })
  // The page announces a vacant conversation region, never a request id
  // or an answer. Only this isolated world holds the mounted decision.
  const roots = new WeakMap()
  let region, session, card, mounted
  const eligible = () => {
    const url = new URL(location.href)
    const ids = url.searchParams.getAll('session')
    return url.origin === trustedOrigin &&
      url.pathname === '/' &&
      ids.length === 1 &&
      !['remote', 'page', 'settings'].some((key) => url.searchParams.has(key)) &&
      ids[0] === region?.dataset.computerSession
      ? ids[0]
      : undefined
  }
  const target = () => {
    if (!session || !region?.isConnected || region.hidden || region.querySelector('[data-approval-key]'))
      return
    const slots = region.querySelectorAll(':scope > [data-computer-approval]')
    if (slots.length === 1 && slots[0].dataset.computerApproval === session) return slots[0]
  }
  const clearCard = () => {
    mounted?.ui.remove()
    mounted = card = undefined
    if (region) delete region.dataset.computerPending
  }
  const refresh = (force = false) => {
    const next = document.getElementById('approval')
    if (force || next !== region || session !== eligible() || (mounted && target() !== mounted.slot)) {
      const previous = session
      clearCard()
      region = next
      session = eligible()
      if (region || previous) ipcRenderer.send('agh:control:view', session)
    }
    if (!card || mounted || !session) return
    const slot = target()
    if (!slot) return
    const current = card
    const { id, revision, viewGeneration } = current
    const ref = { id, revision, viewGeneration }
    try {
      let root = roots.get(slot)
      if (!root) {
        root = slot.attachShadow({ mode: 'closed' })
        roots.set(slot, root)
      }
      const submit = (term, event) => {
        if (
          card !== current ||
          current.phase !== 'pending' ||
          !event.isTrusted ||
          !current.allowedTerms.includes(term) ||
          (current.deadline != null && Date.now() >= current.deadline) ||
          session !== current.session ||
          eligible() !== session ||
          target() !== slot ||
          document.getElementById('approval') !== region ||
          !document.hasFocus() ||
          document.hidden
        )
          return
        const button = event.target?.closest('button')
        if (
          !button ||
          button.disabled ||
          button !== root.activeElement ||
          !button.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
          !slot.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        )
          return
        const rect = button.getBoundingClientRect()
        if (!rect.width || !rect.height) return
        const keyboard = event.type === 'keydown' || event.detail === 0
        if (!keyboard && (event.button !== 0 || event.detail !== 1)) return
        const x = keyboard ? rect.x + rect.width / 2 : event.clientX
        const y = keyboard ? rect.y + rect.height / 2 : event.clientY
        if (document.elementFromPoint(x, y) !== slot || !button.contains(root.elementFromPoint(x, y))) return
        current.phase = 'verifying'
        mounted.ui.verify()
        ipcRenderer.send('agh:control:answer', { ...ref, term })
      }
      const { mountComputerApproval } = require('../../web/src/regions/computer-approval.tsx')
      mounted = { slot, ui: mountComputerApproval(root, current, submit) }
    } catch {
      clearCard()
      ipcRenderer.send('agh:control:unavailable', ref)
    }
  }
  ipcRenderer.on('agh:control:card', (_, next) => {
    if (next.phase !== 'pending' && next.phase !== 'verifying') {
      if (card?.viewGeneration === next.viewGeneration) clearCard()
      return
    }
    if (!session || next.session !== session || session !== eligible()) return
    if (card?.viewGeneration === next.viewGeneration) {
      if (next.phase === 'verifying' && card.phase !== 'verifying') {
        card.phase = 'verifying'
        mounted?.ui.verify()
      }
      return
    }
    clearCard()
    card = next
    region.dataset.computerPending = session
    refresh()
  })
  ipcRenderer.on('agh:control:refresh', () => refresh(true))
  new MutationObserver(() => refresh()).observe(document, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-computer-session', 'data-computer-approval', 'hidden', 'data-approval-key'],
  })
  window.addEventListener('pagehide', clearCard)
  window.navigation?.addEventListener('currententrychange', () => refresh(true))
  refresh()
}
