/** @vitest-environment happy-dom */

import type { PackageCatalogDescriptor } from '@agnes/protocol'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { PluginView } from '../src/pages/plugins/admin-view.js'
import { marketInstallBlocker } from '../src/pages/plugins/community-market.js'
import { marketStorageKey } from '../src/pages/plugins/market-pins.js'
import { MarketTab } from '../src/pages/plugins/market-tab.js'

import { channelCatalogEntry, createMarketHarness, marketButton } from './plugin-market-helpers.js'

afterEach(() => document.body.replaceChildren())

describe('market favorites', () => {
  it('distinguishes a catalog read from a denied install with an authoritative inventory', () => {
    const { view } = createMarketHarness({})
    const t = (key: string) => key
    const blocked = { ...view, canEffect: () => false } as PluginView
    view.state.loading = true
    expect(marketInstallBlocker(blocked, t)).toBe('market.loading')
    view.state.connection = 'forbidden'
    expect(marketInstallBlocker(blocked, t)).toBe('add.forbidden')
    view.state.connection = 'connected'
    view.state.loading = false
    expect(marketInstallBlocker(blocked, t)).toBe('add.forbidden')
    expect(marketInstallBlocker(view, t)).toBeUndefined()
    view.state.inventoryAuthoritative = false
    expect(marketInstallBlocker(blocked, t)).toBe('market.inventoryFailed')
  })

  it('isolates favorites by source, backend, profile and auth scope without pruning absent packages', async () => {
    const item = channelCatalogEntry('pinned', 'Example', '2')
    const local = {
      ...item,
      source: { type: 'file', ref: 'file:./other' },
      presentation: { origin: 'local-source', rows: [] },
    } satisfies PackageCatalogDescriptor
    const { view } = createMarketHarness({ catalog: [item, local] })
    const scope = {
      clientId: 'test',
      authScope: 'owner',
      profile: 'main',
      permissions: ['packages.read'] as const,
      readOnly: true,
    }
    view.state.connection = 'loading'
    view.state.loading = true
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const render = () => act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
    const favorites = () => marketButton(host, '[data-testid="market-favorites"]')
    const gallery = () => host.querySelector('[data-testid="market-list"]')
    const pin = (source: string) => marketButton(host, `[data-market-pin="${source}:${item.id}"]`)
    const url = location.href
    try {
      await render()
      expect(host.querySelector('.plugin-source-filter')).toBeNull()
      expect(host.textContent).toContain('market.loading')
      view.state.context = scope
      view.state.connection = 'connected'
      view.state.loading = false
      await render()
      expect(host.querySelector('.plugin-source-filter')).not.toBeNull()
      expect(host.querySelectorAll('[data-testid="market-card"]')).toHaveLength(2)
      expect(host.querySelectorAll('[data-testid="market-card"] .market-scenario')).toHaveLength(2)
      await act(async () => pin('official').click())
      expect(pin('official').getAttribute('aria-pressed')).toBe('true')
      expect(pin('local').getAttribute('aria-pressed')).toBe('false')
      expect(document.activeElement).toBe(pin('official'))
      expect(gallery()?.querySelectorAll('article')).toHaveLength(2)
      expect(gallery()?.querySelector('article [data-market-pin]')).toBe(pin('official'))
      expect(favorites().textContent).toContain('(1)')
      await act(async () => favorites().click())
      expect(gallery()?.querySelectorAll('article')).toHaveLength(1)
      expect(gallery()?.querySelector('[data-testid="plugin-summary"]')).not.toBeNull()
      view.state.context = { ...scope, profile: 'other' }
      await render()
      expect(favorites().textContent).toContain('(0)')
      expect(host.querySelector('[data-testid="market-undo"]')).toBeNull()
      view.state.context = { ...scope, authScope: 'another' }
      await render()
      expect(favorites().textContent).toContain('(0)')
      view.state.context = scope
      history.replaceState(null, '', '?remote=https%3A%2F%2Fexample.test')
      await render()
      expect(favorites().textContent).toContain('(0)')
      history.replaceState(null, '', url)
      view.state.catalog = [local]
      await render()
      expect(favorites().textContent).toContain('(0)')
      await act(async () => pin('local').click())
      view.state.catalog = [local, { ...item, version: '2.0.0' }]
      await render()
      await act(async () => favorites().click())
      expect(favorites().textContent).toContain('(2)')
      expect(gallery()?.querySelectorAll('article')).toHaveLength(2)
      expect(gallery()?.querySelectorAll('article .market-scenario')).toHaveLength(2)
      expect(gallery()?.textContent).toContain('2.0.0')
      await act(async () => pin('local').click())
      await act(async () => pin('official').click())
      expect(favorites().textContent).toContain('(0)')
      expect(host.textContent).toContain('market.noFavorites')
      expect(document.activeElement).toBe(favorites())
      await act(async () => marketButton(host, '[data-testid="market-undo"]').click())
      expect(gallery()?.querySelectorAll('article')).toHaveLength(1)
      expect(document.activeElement).toBe(pin('official'))
    } finally {
      history.replaceState(null, '', url)
      await act(async () => root.unmount())
    }
  })

  it('restores legacy folded pins as favorites and invalidates stale undo across tabs', async () => {
    const one = channelCatalogEntry('sync-first', 'First', '1')
    const two = channelCatalogEntry('sync-second', 'Second', '1')
    const { view } = createMarketHarness({ catalog: [one, two] })
    view.state.context = {
      clientId: 'test',
      profile: 'tab-sync',
      permissions: ['packages.read'],
      readOnly: true,
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const button = (selector: string) => marketButton(host, selector)
    const key = marketStorageKey(view.state.context)!
    const pins = () => JSON.parse(localStorage.getItem(key)!).pins
    localStorage.setItem(key, JSON.stringify({ pins: [`official:${one.id}`], folded: true }))
    try {
      await act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
      expect(button(`[data-market-pin="official:${one.id}"]`).getAttribute('aria-pressed')).toBe('true')
      await act(async () => button(`[data-market-pin="official:${two.id}"]`).click())
      await act(async () => button('[data-testid="market-favorites"]').click())
      expect(host.querySelector('[data-market-pin]')?.getAttribute('data-market-pin')).toBe(
        `official:${two.id}`,
      )
      await act(async () => button('[data-testid="market-undo"]').click())
      expect(pins()).toEqual([`official:${one.id}`])
      await act(async () => button('[data-testid="market-discover"]').click())
      await act(async () => button(`[data-market-pin="official:${one.id}"]`).click())
      const external = JSON.stringify({ pins: [`official:${two.id}`], folded: false })
      localStorage.setItem(key, external)
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key, newValue: external }))
      })
      expect(host.querySelector('[data-testid="market-undo"]')).toBeNull()
      expect(button(`[data-market-pin="official:${two.id}"]`).getAttribute('aria-pressed')).toBe('true')
      await act(async () => button(`[data-market-pin="official:${one.id}"]`).click())
      expect(pins()).toEqual([`official:${one.id}`, `official:${two.id}`])
      // Another tab removed the first favorite, but its storage event has not arrived yet.
      localStorage.setItem(key, external)
      await act(async () => button(`[data-market-pin="official:${one.id}"]`).click())
      expect(pins()).toEqual([`official:${one.id}`, `official:${two.id}`])
      await act(async () => button('[data-testid="market-undo"]').click())
      expect(pins()).toEqual([`official:${two.id}`])
    } finally {
      await act(async () => root.unmount())
      localStorage.removeItem(key)
    }
  })
})
