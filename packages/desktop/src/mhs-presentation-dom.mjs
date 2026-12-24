/* Evaluated as a function in the scoped MHS frame. No Electron APIs are exposed here. */
export function applyMhsPresentation({ css, pages, siteOrigin, workbenchOrigin }) {
  const marker = 'data-agh-mhs-desktop'
  const artIcons = [
    'M3.5 2.5h9a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2ZM4.5 5.5l2.5 2-2.5 2M8.5 9.5H11',
    'M7.5 11H2.3a.8.8 0 0 1-.8-.8V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1M6 11v2.5m-2 0h4m2-7h3.5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H10a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Zm1.5 5h.5',
    'M1.5 5V3.5a2 2 0 0 1 2-2H5m6 0h1.5a2 2 0 0 1 2 2V5m0 6v1.5a2 2 0 0 1-2 2H11m-6 0H3.5a2 2 0 0 1-2-2V11M2.8 8S5 4.8 8 4.8 13.2 8 13.2 8 11 11.2 8 11.2 2.8 8 2.8 8Zm7 0a1.8 1.8 0 1 1-3.6 0 1.8 1.8 0 0 1 3.6 0Z',
    'M8.5 4.5a2.75 2.75 0 1 1-5.5 0 2.75 2.75 0 0 1 5.5 0ZM1.5 14a4.5 4.5 0 0 1 6.2-4.2M9.2 12.1l2 2 3.3-4.1',
  ]
  const playIcon = 'M4 3.6a1 1 0 0 1 1.5-.87l6.7 4.4a1 1 0 0 1 0 1.74l-6.7 4.4A1 1 0 0 1 4 12.4z'
  const enterIcon =
    'M4.8 2H12C13.1046 2 14 2.89543 14 4V12C14 13.1046 13.1046 14 12 14H4.8M1.6 8H9.6M6.8 10.8L9.6 8L6.8 5.2'

  function insertIcon(container, pathData, strokeWidth = 1.5) {
    if (!container || container.querySelector('.agh-mhs-icon')) return
    const namespace = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(namespace, 'svg')
    svg.classList.add('agh-mhs-icon')
    svg.setAttribute('width', '16')
    svg.setAttribute('height', '16')
    svg.setAttribute('viewBox', '0 0 16 16')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('aria-hidden', 'true')
    const path = document.createElementNS(namespace, 'path')
    path.setAttribute('d', pathData)
    path.setAttribute('stroke', 'currentColor')
    path.setAttribute('stroke-width', strokeWidth)
    path.setAttribute('stroke-linecap', 'round')
    path.setAttribute('stroke-linejoin', 'round')
    svg.append(path)
    container.prepend(svg)
  }

  function pageMatches() {
    const path = location.pathname.replace(/\/?$/, '/').replace(/^\/en\//, '/')
    return (
      location.origin === siteOrigin &&
      Object.hasOwn(pages, path) &&
      document.documentElement.dataset.sitePage === pages[path] &&
      document.querySelector('header.hero-header .primary-navigation')
    )
  }

  if (!pageMatches() || document.documentElement.hasAttribute(marker)) return

  const stylesheet = new CSSStyleSheet()
  stylesheet.replaceSync(css)
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, stylesheet]
  const motionObserver = new MutationObserver((changes) => {
    for (const change of changes) {
      const button = change.target.closest?.('button') ?? change.target.parentElement?.closest('button')
      if (button) setMotionAppearance(button)
    }
  })

  function setMotionAppearance(button) {
    const label = button.textContent.trim()
    button.title = label
    button.toggleAttribute('data-motion-paused', !/^(?:暂停|Pause\b)/i.test(label))
  }

  const colors = new Map()
  function applyColors() {
    for (const [name, value] of colors) document.documentElement.style.setProperty(name, value)
  }

  function apply() {
    const root = document.documentElement
    root.toggleAttribute(marker, Boolean(pageMatches()))
    motionObserver.disconnect()
    if (!root.hasAttribute(marker)) return
    applyColors()

    const header = document.querySelector('.hero-header')
    const nav = header.querySelector('.primary-navigation')
    const actions = header.querySelector('.header-actions')
    const contact = actions?.querySelector('.header-contact')
    const languages = header.querySelector('.language-links')
    if (contact) nav.append(contact)
    if (actions && languages && languages.parentElement !== actions) actions.append(languages)
    const launch = header.querySelector('.header-launch')
    launch?.classList.remove('button', 'button--secondary')
    insertIcon(launch, enterIcon, 1.2)

    if (root.lang === 'zh-CN') {
      document.querySelectorAll('.language-links [data-language="en"]').forEach((link) => {
        if (link.textContent === 'English') link.textContent = '英文'
      })
      const title = document.querySelector('#hero-title')
      if (
        title?.children.length === 2 &&
        title.children[0].textContent === '让智能，' &&
        title.children[1].textContent === '触及现实。'
      )
        title.textContent = '让智能，触及现实'
      const description = document.querySelector('.hero-description')
      if (description?.children.length === 2) {
        for (const line of description.children) {
          const compact = line.textContent
            .replace(' MHS + MOS ', 'MHS+MOS')
            .replace('双 Loop RSI ', '双LoopRSI')
            .replace(/(?<!AGH) Agent /, 'Agent')
          if (line.textContent !== compact) line.textContent = compact
        }
      }
    } else {
      const title = document.querySelector('#hero-title')
      if (title?.children.length === 2)
        title.textContent = [...title.children].map((line) => line.textContent).join(' ')
    }

    insertIcon(document.querySelector('.hero-action .button'), playIcon)
    document.querySelectorAll('.hero-concepts li').forEach((item, index) => {
      if (artIcons[index]) insertIcon(item, artIcons[index], 1.25)
    })
    document
      .querySelectorAll('.entrance-copy a, .bridge-copy a, .next-copy a, .form-onboarding')
      .forEach((link) => {
        link.classList.add('section-link')
      })

    document.querySelectorAll('button[data-motion-toggle], button[data-rsi-toggle]').forEach((button) => {
      button.classList.add('button--motion')
      setMotionAppearance(button)
      motionObserver.observe(button, { childList: true, characterData: true, subtree: true })
    })
  }

  window.addEventListener('message', (event) => {
    if (
      event.source !== window.parent ||
      event.origin !== workbenchOrigin ||
      event.data?.type !== 'agh:mhs-colors'
    )
      return
    for (const [name, value] of Object.entries(event.data.colors ?? {})) {
      if (/^--agnes-[a-z-]+$/.test(name) && typeof value === 'string' && CSS.supports('color', value))
        colors.set(name, value)
    }
    applyColors()
    window.parent.postMessage('agh:mhs-colors-applied', workbenchOrigin)
  })
  apply()
  function reveal() {
    window.parent.postMessage('agh:mhs-presentation-ready', workbenchOrigin)
  }
  reveal()
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) reveal()
  })
  document.addEventListener('astro:after-swap', apply)
  document.addEventListener(
    'click',
    (event) => {
      if (!document.documentElement.hasAttribute(marker) || window.scrollY > 1) return
      const link = event.target.closest?.('a[data-language]')
      if (link?.origin === siteOrigin && link.hash) {
        // The site keeps section links when changing language. A manually cleared scroll position
        // takes precedence over an anchor left in the address bar.
        const destination = new URL(link.href)
        destination.hash = ''
        link.href = destination.href
      }
    },
    { capture: true },
  )
}
