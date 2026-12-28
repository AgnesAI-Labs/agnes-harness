import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readWebStyleSource } from '../../../tools/web-style-source.mjs'

const css = readWebStyleSource(resolve(__dirname, '../public/style.css')).replace(/\/\*[\s\S]*?\*\//g, '')

/** Every innermost style rule, with its at-rule headers dropped from the selector. */
function rules(): { selectors: string[]; body: string }[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, head = '', body = '']) => ({
    selectors: (head.split(/[;{}]/).pop() ?? '')
      .split(/,(?![^(]*\))/)
      .map((selector) => selector.trim().replace(/\s+/g, ' ')),
    body,
  }))
}

const ruleBody = (selector: string) => rules().find((rule) => rule.selectors.includes(selector))?.body

describe('home page layout', () => {
  it('shares a shrinking 776px column across chat, composer and default plugin views', () => {
    expect(css).toContain('--chat-content-width: 776px;')
    expect(css).toContain('--composer-card-max-width: var(--chat-content-width);')
    expect(ruleBody('.home-page[data-testid="home-page-plugins"]')).toMatch(
      /width: min\(calc\(100% - 2rem\), var\(--chat-content-width\)\)/,
    )
    expect(css).toContain('--home-page-top: 60px;')
    expect(ruleBody('.home-page')).toContain('padding: var(--home-page-top-inset, var(--home-page-top))')
    expect(ruleBody('.home-page[data-testid="home-page-plugins"]')).toContain('padding-inline: 0;')
    expect(ruleBody('#empty-state')).toMatch(/padding: 0 var\(--s16\) 2.75rem/)
    expect(ruleBody('.topbar-row')).toMatch(/min-height: 3.5rem/)
    expect(css).not.toContain('grid-template-columns: 260px minmax(0, 1fr)')
  })

  it('separates independent marketplace blocks with the 28px spacing step', () => {
    expect(css).toContain('--s28: 28px;')
    expect(ruleBody('.home-page[data-testid="home-page-plugins"]')).toContain('gap: var(--s28)')
    expect(ruleBody('.plugins-page-tabs > .agh-scroll-tabs-viewport')).toContain('margin-bottom: var(--s28)')
    expect(ruleBody('.plugins-page-panel')).toContain('gap: var(--s28)')
    expect(ruleBody('.plugins-page-gallery')).toContain('gap: var(--s16)')
    expect(ruleBody('.plugins-page-card')).toContain('padding: var(--s16)')
  })

  it('uses the 20px secondary step for sidebar edges and functional groups', () => {
    expect(ruleBody('.sidebar')).toContain('padding: var(--s20) var(--s16)')
    const head = rules()
      .filter((rule) => rule.selectors.includes('.sidebar-head'))
      .map((rule) => rule.body)
      .join('')
    expect(head).toContain('margin: 0 0 var(--s20)')
    expect(ruleBody('#sessions')).toContain('gap: var(--s20)')
    expect(ruleBody('#sessions')).toContain('padding-top: var(--s20)')
    expect(ruleBody('.backend-session-tabs > .ant-tabs-nav')).toContain('margin: 0 0 var(--s20)')
    expect(ruleBody('.backend-session-native')).toContain('gap: var(--s20)')
    expect(ruleBody('.sidebar-footer')).toContain('margin: var(--s20) 0 0')
    expect(ruleBody('.sidebar-footer')).toContain('padding: 0')
  })

  it('uses 12px inside sidebar navigation controls', () => {
    for (const selector of [
      '.sidebar-actions :where(#new)',
      '.sidebar-search :where(#session-search)',
      '.home-entry',
    ]) {
      expect(ruleBody(selector)).toContain('gap: var(--s12)')
      expect(ruleBody(selector)).toContain('padding: 0 var(--s12)')
    }
  })

  it('keeps navigation and nested controls on the 2px micro-spacing step', () => {
    expect(ruleBody('.home-entries')).toContain('gap: var(--s2)')
    expect(ruleBody('.backend-session-tabs > .ant-tabs-nav .ant-tabs-nav-list')).toContain(
      'padding: var(--s2)',
    )
    expect(ruleBody('.sidebar-section-heading')).toContain('gap: var(--s4)')
  })

  it('shares pill search geometry across plugins and agents', () => {
    for (const toolbar of ['.plugins-page-panel [data-testid="plugin-toolbar"]', '.agents-search']) {
      expect(ruleBody(`${toolbar} .agh-search-bar-field > svg`)).toContain('inset-inline-end: var(--s12)')
      const input = ruleBody(`${toolbar} .agh-search-bar-field > input`)
      expect(input).toContain('padding-inline: var(--s12) calc(var(--s12) * 2 + var(--s16))')
      expect(input).toContain('border-radius: var(--radius-pill)')
    }
  })

  it('uses 4px gaps around marketplace version metadata', () => {
    expect(ruleBody('.plugins-page-card-footer-meta')).toContain('gap: var(--s4)')
    const version = ruleBody('.plugins-page-version-chip.agnes-ui-select.plugins-page-version-control')
    expect(version).toContain('gap: var(--s4)')
    expect(version).toContain('padding: 0;')
    expect(ruleBody('.home-entries')).toContain('gap: var(--s2)')
  })

  it('caps all workspace columns even when responsive rules replace their width', () => {
    expect(css).toContain('--admin-content-width: var(--chat-content-width)')
    expect(css).toContain('--settings-column: var(--chat-content-width)')
    expect(ruleBody('.home-page')).toContain('max-width: var(--chat-content-width)')
    expect(ruleBody('#empty-state')).toContain('max-width: var(--chat-content-width)')
    expect(css).toMatch(
      /#composer,\s*\.application-work-actions \{[^}]*max-width: var\(--chat-content-width\)/,
    )
    expect(ruleBody('.composer-meta')).toContain('max-width: var(--chat-content-width)')
  })

  it('reserves no dock column on main while a home page shows', () => {
    // The open session dock shrinks main from the side; a home page hides the dock, so the same
    // rules would leave the page off-centre once the session restores its open dock after load.
    const offenders = rules().flatMap(({ selectors, body }) =>
      /(^|;)\s*(padding|margin)(-inline|-left|-right)?(-start|-end)?\s*:/.test(body)
        ? selectors.filter(
            (selector) =>
              /\bmain\S*:has\(\.workbench-(right|bottom)-open\)/.test(selector) &&
              !selector.includes('main:not([data-home-page])'),
          )
        : [],
    )
    expect(offenders).toEqual([])
    expect(css).toMatch(/main:not\(\[data-home-page\]\):has\(\.workbench-right-open\) \{[^}]*padding-right/)
  })

  it('centres the page in the whole main area with symmetric gutters', () => {
    expect(ruleBody('.home-page')).toMatch(/margin: 0 auto;/)
    expect(ruleBody('.home-page-host')).toMatch(/scrollbar-gutter: stable both-edges;/)
    // The session surfaces, docks included, step aside behind the page.
    expect(css).toMatch(/main\[data-home-page\] > :is\(\.workbench-split,/)
  })

  it('lays the home agent cards out as a feed instead of an equal-height grid', () => {
    // Cards differ in height; a grid row would pad every short card with blank space.
    expect(ruleBody('.agent-feed')).toMatch(/columns: 16\.875rem;/)
    expect(ruleBody('.agent-feed')).toMatch(/display: block;/)
    expect(ruleBody('.agent-feed > .agent-card')).toMatch(/break-inside: avoid;/)
  })

  it('keeps agent typography and enlarges titles and summaries in the marketplace', () => {
    expect(ruleBody('.home-page-heading h1')).toContain('font-size: var(--font-size-xl)')
    const runningMode = ruleBody('.agent-card-general .agent-running-mode-select')
    expect(runningMode).toContain('--ant-font-size: var(--font-size-sm)')
    expect(runningMode).toContain('--ant-control-height: var(--control-height-form)')
    expect(css).toContain('max-width: 934px')
    expect(css).toContain('@container (width < 864px)')
    const fontRule = (selector: string) =>
      rules().find(({ selectors, body }) => selectors.includes(selector) && body.includes('font-size:'))?.body
    const agent = fontRule('.agent-card-heading > h3')
    expect(agent).toContain('font-size: var(--font-size-body)')
    expect(agent).toContain('font-weight: var(--font-weight-medium)')
    expect(fontRule('.agent-card-summary')).toContain('font-size: var(--font-size-xs)')
    const market = '.plugins-page-panel[data-plugin-tab="market"] .plugins-page-card'
    expect(fontRule(`${market} h3`)).toContain('font-size: 0.90625rem')
    expect(fontRule(`${market} h3`)).toContain('font-weight: 610')
    expect(fontRule(`${market} > p`)).toContain('font-size: var(--font-size-sm)')
  })

  it('lifts the brand mark onto the midline of the name and the collapse button', () => {
    // The mark's ink sits low in its square, so its box is raised to centre what the eye sees.
    expect(ruleBody('.sidebar-head .brand-mark-image')).toMatch(/translate: 0 -2px;/)
    expect(ruleBody('.brand-lockup')).toMatch(/align-items: center;/)
  })

  it('keeps the sidebar footer pinned: the sidebar clips, only the session list scrolls', () => {
    expect(ruleBody('.sidebar')).toMatch(/overflow: hidden;/)
    expect(ruleBody('.sidebar-footer')).toMatch(/flex: none;/)
    expect(ruleBody('.backend-session-native > .sidebar-leading')).toMatch(/overflow-y:\s*visible;/)
  })
})
