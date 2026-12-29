/** @vitest-environment happy-dom */

import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { MarketTab } from '../src/pages/plugins/market-tab.js'

import { channelCatalogEntry, createMarketHarness, marketButton } from './plugin-market-helpers.js'

afterEach(() => document.body.replaceChildren())

describe('market featured', () => {
  it('shows Browser and Computer Use first without promoting a community namesake or reordering favorites', async () => {
    const browser = 'official:@agnes/browser'
    const computer = 'official:@agnes/computer-use'
    const catalog = ['other', 'computer-use', 'browser'].map((slug) => ({
      ...channelCatalogEntry(slug, slug, '1'),
      id: `@agnes/${slug}`,
      provides: ['tool' as const],
    }))
    const community = {
      state: 'ready' as const,
      error: null,
      lastSuccessAt: '2026-12-03T00:00:00.000Z',
      nextAttemptAt: null,
      totalReported: 1,
      items: [
        {
          id: '@agnes/browser',
          name: 'Community browser',
          fullName: 'example/browser',
          description: 'Community',
        },
      ],
      featured: [browser, computer],
    }
    const { view } = createMarketHarness({ catalog, community })
    view.state.communityVersion = 4
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const render = () => act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
    const keys = () =>
      Array.from(host.querySelectorAll('footer [data-market-pin]'), (node) =>
        node.getAttribute('data-market-pin'),
      )
    const click = (selector: string) => act(async () => marketButton(host, selector).click())
    try {
      await render()
      expect(keys()).toEqual([browser, computer, 'official:@agnes/other', 'community:@agnes/browser'])
      expect(host.querySelectorAll('[data-testid="market-card"] .market-featured')).toHaveLength(2)
      expect(host.querySelector('[data-testid="community-card"] .market-featured')).toBeNull()
      await click(`[data-market-pin="${browser}"]`)
      await click(`[data-market-pin="${computer}"]`)
      await click('[data-testid="market-favorites"]')
      expect(keys()).toEqual([computer, browser])
      expect(host.querySelector('.market-featured')).toBeNull()
      await click('[data-testid="market-discover"]')
      view.state.community = {
        ...community,
        featured: ['official:@future/missing', '@agnes/browser', 'official:@agnes/other'],
      }
      await render()
      expect(keys()).toEqual(['community:@agnes/browser', 'official:@agnes/other', computer, browser])
      expect(host.querySelectorAll('.market-featured')).toHaveLength(2)
      view.state.community = { ...community, featured: [] }
      await render()
      expect(keys()[0]).toBe('official:@agnes/other')
      expect(host.querySelector('.market-featured')).toBeNull()
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it('features indexed packages only on Discover and keeps favorites independent across a reordering', async () => {
    const items = ['one', 'two', 'three', 'four', 'five'].map((id) => ({
      id: `@test/${id}`,
      fullName: `test/${id}`,
      description: 'test',
      name: id,
      versions: [
        {
          version: '1.0.0',
          source: { type: 'git' as const, ref: `git:https://github.com/test/${id}.git#${'a'.repeat(40)}` },
          compatibility: { kind: 'undeclared' as const },
          provides: ['tool' as const],
        },
      ],
    }))
    const featured = ['@test/four', '@test/three', '@test/two', '@test/one']
    const community = {
      state: 'ready' as const,
      error: null,
      lastSuccessAt: '2026-12-03T00:00:00.000Z',
      nextAttemptAt: null,
      totalReported: items.length,
      items,
      featured,
    }
    const { view } = createMarketHarness({ community })
    view.state.communityVersion = 4
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const render = () => act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
    const order = () =>
      Array.from(host.querySelectorAll('footer [data-market-pin]'), (node) =>
        node.getAttribute('data-market-pin')?.slice('community:'.length),
      )
    const click = (selector: string) => act(async () => marketButton(host, selector).click())
    try {
      await render()
      expect(order()).toEqual([...featured, '@test/five'])
      expect(host.querySelectorAll('[data-testid="market-featured"]')).toHaveLength(4)
      await click('[data-market-pin="community:@test/four"]')
      await click('[data-market-pin="community:@test/two"]')
      expect(order()).toEqual([...featured, '@test/five'])
      await click('[data-testid="market-favorites"]')
      expect(order()).toEqual(['@test/two', '@test/four'])
      view.state.community = { ...community, featured: ['@test/one', '@test/four'] }
      await render()
      expect(order()).toEqual(['@test/two', '@test/four'])
      await click('[data-testid="market-discover"]')
      expect(order()).toEqual(['@test/one', '@test/four', '@test/two', '@test/three', '@test/five'])
      view.query = 'test'
      await render()
      expect(order()).toEqual(items.map((item) => item.id))
      expect(host.querySelectorAll('[data-testid="market-featured"]')).toHaveLength(0)
      view.query = ''
      view.state.community = { ...community, featured: [] }
      await render()
      expect(order()).toEqual(items.map((item) => item.id))
      view.state.inventoryAuthoritative = false
      await render()
      await click('[data-testid="market-favorites"]')
      await click('[data-market-pin="community:@test/two"]')
      await click('[data-market-pin="community:@test/four"]')
      expect(host.textContent).toContain('market.noFavorites')
      expect(host.textContent).toContain('market.inventoryFailed')
      await click('[data-testid="market-undo"]')
      expect(order()).toEqual(['@test/four'])
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })
})
