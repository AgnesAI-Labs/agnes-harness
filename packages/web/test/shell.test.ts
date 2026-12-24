// @vitest-environment happy-dom

import { setLocaleTranslator } from '@agnes/web-foundation/locale-bridge'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSidebar } from '../src/shell.js'
import { zhT } from './helpers/locale.js'

// i18n: these suites assert zh-CN catalog output; pin the translator before imports run.
setLocaleTranslator(zhT)

afterEach(() => document.body.replaceChildren())

describe('mobile sidebar navigation', () => {
  it('preserves the current reading position when dismissed without restoring it across a session open', () => {
    document.body.innerHTML = `
      <button id="sidebar-backdrop"></button>
      <aside class="sidebar"><button id="sidebar-close"></button></aside>
      <main><button id="sidebar-toggle"></button><section id="transcript"></section></main>
    `
    const narrow = { matches: true, addEventListener: vi.fn() } as unknown as MediaQueryList
    const sidebar = bindSidebar(narrow)
    expect(document.body.dataset.sidebarLayout).toBe('drawer')
    const transcript = document.getElementById('transcript') as HTMLElement
    const toggle = document.getElementById('sidebar-toggle') as HTMLButtonElement
    const close = document.getElementById('sidebar-close') as HTMLButtonElement
    const focus = vi.spyOn(toggle, 'focus')

    transcript.scrollTop = 653.5
    toggle.click()
    transcript.scrollTop = 869
    close.click()

    expect(transcript.scrollTop).toBe(653.5)
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(document.activeElement).toBe(toggle)

    toggle.click()
    transcript.scrollTop = 0
    sidebar.close()
    expect(transcript.scrollTop).toBe(0)

    // A closed drawer has nothing to dismiss, so it must not pull focus to its toggle.
    focus.mockClear()
    sidebar.dismiss()
    expect(focus).not.toHaveBeenCalled()
  })

  it('uses the shared drawer on macOS and clears the overlay when docking', () => {
    document.documentElement.dataset.aghDesktopChrome = 'mac'
    document.body.innerHTML = `
      <button id="sidebar-backdrop"></button>
      <aside class="sidebar"><button id="sidebar-close"></button></aside>
      <main><button id="sidebar-toggle"></button></main>
    `
    const narrow = Object.assign(new EventTarget(), { matches: true })
    const sidebar = bindSidebar(narrow as unknown as MediaQueryList)
    const toggle = document.querySelector<HTMLButtonElement>('#sidebar-toggle')
    try {
      expect(document.body.dataset.sidebarLayout).toBe('drawer')
      expect(toggle?.getAttribute('aria-expanded')).toBe('false')
      toggle?.click()
      expect(document.querySelector('main')?.inert).toBe(true)
      narrow.matches = false
      narrow.dispatchEvent(new Event('change'))
      expect(document.body.dataset.sidebarLayout).toBe('docked')
      expect(document.body.classList.contains('sidebar-open')).toBe(false)
      expect(document.querySelector('main')?.inert).toBe(false)
      expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    } finally {
      sidebar.dispose()
      document.body.classList.remove('sidebar-collapsed')
      delete document.documentElement.dataset.aghDesktopChrome
    }
  })

  it('moves focus to the cloud stage menu when collapsing the docked sidebar on cloud', () => {
    document.body.dataset.aghActiveBackend = 'cloud'
    document.body.innerHTML = `
      <button id="sidebar-backdrop"></button>
      <aside class="sidebar"><button id="sidebar-close"></button></aside>
      <section class="backend-cloud-stage"><button class="backend-cloud-menu"></button></section>
      <main><button id="sidebar-toggle"></button></main>
    `
    const narrow = Object.assign(new EventTarget(), { matches: false })
    const sidebar = bindSidebar(narrow as unknown as MediaQueryList)
    const close = document.getElementById('sidebar-close') as HTMLButtonElement
    const toggle = document.getElementById('sidebar-toggle') as HTMLButtonElement
    const cloudMenu = document.querySelector<HTMLButtonElement>('.backend-cloud-menu')
    cloudMenu?.addEventListener('click', () => toggle.click())
    try {
      close.focus()
      close.click()
      expect(document.body.classList.contains('sidebar-collapsed')).toBe(true)
      expect(document.activeElement).toBe(cloudMenu)

      cloudMenu?.click()
      expect(document.body.classList.contains('sidebar-collapsed')).toBe(false)
      expect(document.activeElement).toBe(close)
    } finally {
      sidebar.dispose()
      document.body.classList.remove('sidebar-collapsed')
      delete document.body.dataset.aghActiveBackend
    }
  })
})
