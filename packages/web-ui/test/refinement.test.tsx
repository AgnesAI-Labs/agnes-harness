/** @vitest-environment happy-dom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readWebUiStyleSource } from '../../../tools/web-style-source.mjs'
import { mountRegion, PageHeader, ScrollTabs, Segmented, Select } from '../src/index.js'

const root = resolve(import.meta.dirname, '../../..')
const tokens = readFileSync(resolve(root, 'packages/web/public/styles/01-tokens.css'), 'utf8')
const refinement = readFileSync(resolve(root, 'packages/web-ui/src/refinement.css'), 'utf8')

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
})
function render(element: Parameters<typeof mountRegion>[1]) {
  const host = document.createElement('div')
  document.body.append(host)
  cleanups.push(mountRegion(host, element))
  return host
}
const token = (name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(tokens)?.[1]?.trim()

describe('refinement tokens', () => {
  it('declares the System Settings type scale and page rhythm', () => {
    expect(token('--font-size-title')).toBe('1.625rem')
    expect(token('--font-weight-bold')).toBe('700')
    expect(token('--font-size-caption')).toBe('0.78125rem')
    expect(token('--space-section')).toBe('28px')
    expect(token('--row-min-height')).toBe('2.875rem')
  })

  it('keeps the 8/10/14/20 radius scale and gives controls native proportions', () => {
    expect(['sm', 'md', 'lg', 'xl'].map((step) => token(`--radius-${step}`))).toEqual([
      '8px',
      '10px',
      '14px',
      '20px',
    ])
    expect(token('--control-height')).toBe('1.75rem')
    expect(token('--switch-width')).toBe('2.375rem')
    expect(token('--switch-height')).toBe('1.375rem')
    expect(token('--icon-stroke')).toBe('1.5')
    expect(token('--icon-stroke-strong')).toBe('1.75')
  })

  it('keeps the shared motion timings and the legacy exit token', () => {
    const durations = ['fast', 'short', 'base', 'long'].map((step) =>
      Number.parseInt(token(`--motion-${step}`)!, 10),
    )
    expect(durations).toEqual([120, 160, 200, 220])
    expect(Number(token('--motion-exit'))).toBeLessThan(1)
    expect(token('--press-scale')).toBe('0.985')
  })

  it('draws hairlines on dense screens and continuous corners only where the engine supports them', () => {
    expect(token('--hairline')).toBe('1px')
    expect(tokens).toMatch(/@media \(min-resolution: 2dppx\) \{\s*:root \{\s*--hairline: 0\.5px;/)
    expect(token('--corner-shape')).toBe('round')
    expect(tokens).toMatch(/@supports \(corner-shape: squircle\) \{\s*:root \{\s*--corner-shape: squircle;/)
    // Outside the @supports block no rule asks for a squircle.
    const outside = refinement.replace(/@supports \(corner-shape: squircle\) \{[\s\S]*?\n {2}\}\n/, '')
    expect(outside).not.toContain('corner-shape')
  })

  it('does not tighten CJK titles', () => {
    expect(tokens).toMatch(/:root:lang\(zh\),[\s\S]*?--tracking-title: 0;/)
  })
})

describe('refinement stylesheet', () => {
  it('is composed last into the theme bridge asset, inside canonical layers', () => {
    const composed = readWebUiStyleSource(resolve(root, 'packages/web-ui/src/tokens.css'))
    expect(composed).not.toContain('@import')
    expect(composed.indexOf('.agh-segmented {')).toBeGreaterThan(composed.indexOf('.agh-btn--primary'))
    expect(composed.trimEnd().endsWith('}')).toBe(true)
  })

  it('reads tokens only: no colour value, so a skin override reaches every control', () => {
    const body = refinement.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(body).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i)
    expect(body).not.toContain('--agnes-color-')
    expect(body).not.toContain('--ant-color-primary:')
  })

  it('keeps translucency to menus and option lists', () => {
    const rules = [
      ...refinement.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*backdrop-filter:[^{}]*)\}/g),
    ].map(([, selector = '', body = '']) => ({
      selector: selector.replace(/\s+/g, ' ').trim(),
      filters: [...body.matchAll(/(?:^|;)\s*((?:-webkit-)?backdrop-filter):\s*([^;]+)(?=;|$)/g)].map(
        ([, property, value = '']) => [property, value.trim()],
      ),
    }))
    expect(
      rules
        .filter(({ filters }) => filters.some(([, value]) => value !== 'none'))
        .map(({ selector }) => selector),
    ).toEqual(['.agh-menu-popup .agh-menu, .ant-select-dropdown:not(.agnes-ui-text-select)'])
    expect(rules.filter(({ filters }) => filters.every(([, value]) => value === 'none'))).toEqual([
      {
        selector:
          ':is( .agnes-ui-text-select.ant-select-dropdown, .select-picker-panel.agnes-ui-text-menu, .agnes-ui-text-menu .agh-menu )',
        filters: [
          ['-webkit-backdrop-filter', 'none'],
          ['backdrop-filter', 'none'],
        ],
      },
    ])
  })

  it('declares every animation and spring transition under prefers-reduced-motion: no-preference', () => {
    const start = refinement.indexOf('@media (prefers-reduced-motion: no-preference)')
    expect(start).toBeGreaterThan(-1)
    const before = refinement.slice(0, start).replace(/@keyframes [\s\S]*?\n {2}\}\n/g, '')
    expect(before).not.toMatch(/\banimation(-name)?:/)
    // Outside the gate only colour, shadow and the press ease are declared; nothing glows.
    expect(before).not.toMatch(/transition:[^;]*box-shadow[^;]*var\(--motion-(medium|long)\)/)
  })

  it('animates menus only for the pointer and tab panels for both input modes', () => {
    expect(refinement).not.toContain('data-agnes-input')
    expect(refinement).toMatch(
      /\.agh-menu-popup--pointer,\s+\.ant-select-dropdown\.agnes-ui-select--pointer,\s+\.agnes-ui-popover--pointer[^{}]+\{[^}]*animation-name: agh-pop-in/,
    )
    expect(refinement).toMatch(/\.ant-tabs-tabpane-active[^}]*animation: agh-rise-in/)
  })
})

describe('refined primitives', () => {
  it('renders a segmented control as one radio group whose picked segment follows the value', () => {
    const onChange = vi.fn()
    const host = render(
      createElement(Segmented, {
        label: 'Text size',
        value: 'standard',
        onChange,
        testId: 'size',
        options: [
          { value: 'small', label: 'Small' },
          { value: 'standard', label: 'Standard' },
          { value: 'large', label: 'Large', disabled: true },
        ],
      }),
    )
    const group = host.querySelector('[role="radiogroup"]')!
    expect(group.getAttribute('aria-label')).toBe('Text size')
    expect(group.getAttribute('data-testid')).toBe('size')
    const radios = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
    expect(radios.map((radio) => radio.checked)).toEqual([false, true, false])
    expect(new Set(radios.map((radio) => radio.name)).size).toBe(1)
    expect(radios[2]?.disabled).toBe(true)
    expect(group.querySelectorAll('.agh-segmented-thumb')).toHaveLength(1)
    expect(readFileSync(resolve(import.meta.dirname, '../src/refinement.css'), 'utf8')).toMatch(
      /@media \(max-width: 767px\) \{\s*\.agh-segmented > \.agh-segmented-option \{[^}]*min-height: var\(--control-height-touch\);/,
    )
    radios[1]?.focus()
    radios[1]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    expect(document.activeElement).toBe(radios[0])
    expect(onChange).toHaveBeenLastCalledWith('small')
    radios[0]?.click()
    expect(onChange).toHaveBeenCalledWith('small')
    // Controlled: the picked segment moves only when the caller passes the new value.
    expect(radios[1]?.checked).toBe(true)
  })

  it('renders a page header as a title, one description and its actions', () => {
    const host = render(
      createElement(PageHeader, {
        title: 'Plugins',
        description: 'Add capabilities to Agnes.',
        headingId: 'plugins-title',
        actions: createElement('span', { 'data-testid': 'action' }),
      }),
    )
    const heading = host.querySelector('h1.agh-page-title')!
    expect(heading.id).toBe('plugins-title')
    expect(heading.textContent).toBe('Plugins')
    expect(host.querySelector('.agh-page-description')?.textContent).toBe('Add capabilities to Agnes.')
    expect(host.querySelector('.agh-page-header-actions [data-testid="action"]')).toBeTruthy()
    expect(render(createElement(PageHeader, { title: 'Automation' })).querySelector('p')).toBeNull()
  })

  it('moves tab focus by arrow and preserves panel content when selection changes', async () => {
    function Fixture() {
      const [activeKey, onChange] = useState('installed')
      return createElement(ScrollTabs<string>, {
        activeKey,
        onChange,
        label: 'Plugins',
        items: [
          { key: 'installed', label: 'Installed', children: createElement('input', { defaultValue: '' }) },
          { key: 'market', label: 'Market', children: 'Find a plugin' },
        ],
      })
    }
    const host = render(createElement(Fixture))
    const [installed, market] = host.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    const [installedPanel, marketPanel] = host.querySelectorAll<HTMLElement>('[role="tabpanel"]')
    const search = installedPanel!.querySelector<HTMLInputElement>('input')!
    search.value = 'calendar'
    installed?.focus()
    installed?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    expect(document.activeElement).toBe(market)
    expect(installed?.getAttribute('aria-selected')).toBe('true')
    expect([installed?.tabIndex, market?.tabIndex]).toEqual([-1, 0])
    market?.click()
    await vi.waitFor(() => expect(market?.getAttribute('aria-selected')).toBe('true'))
    expect(installedPanel?.hidden).toBe(true)
    expect(marketPanel?.hidden).toBe(false)
    expect(installedPanel?.querySelector('input')).toBe(search)
    expect(search.value).toBe('calendar')
  })

  it('ends plain and searchable selects in the same neutral down-chevron', () => {
    const options = [{ value: 'a', label: 'A' }]
    const plain = render(createElement(Select, { options, value: 'a', 'aria-label': 'Language' }))
    expect(plain.querySelector('.agh-popup-chevrons')?.getAttribute('aria-hidden')).toBe('true')
    const searchable = render(createElement(Select, { options, value: 'a', showSearch: true }))
    expect(searchable.querySelector('.agh-popup-chevrons')?.getAttribute('aria-hidden')).toBe('true')
  })
})
