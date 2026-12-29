/** @vitest-environment happy-dom */

import type { PackageCatalogDescriptor, PackageInstalledDescriptor } from '@agnes/protocol'
import { PushStack } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MarketTab } from '../src/pages/plugins/market-tab.js'

import { channelCatalogEntry, createMarketHarness, marketButton } from './plugin-market-helpers.js'

afterEach(() => document.body.replaceChildren())

describe('market updates', () => {
  it('keeps favorites in page memory when storage is unavailable, and filters to supported newer releases', async () => {
    const item = channelCatalogEntry('pin-update', 'Plugin', '1')
    const current: PackageInstalledDescriptor = {
      ...item,
      trusted: true,
      desired: 'enabled',
      actual: 'running',
      blockers: [],
    }
    const { view } = createMarketHarness({
      catalog: [
        item,
        { ...item, version: '1.10.0' },
        { ...item, version: '1.2.0' },
        { ...item, version: '2.0.0', compatibility: 'unsupported' },
        channelCatalogEntry('other', 'Other', '2'),
      ],
      installed: [current],
    })
    view.state.context = {
      clientId: 'test',
      profile: 'storage',
      readOnly: true,
      permissions: ['packages.read'],
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const storage = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('Unavailable')
    })
    try {
      await act(async () =>
        root.render(
          createElement(
            PushStack,
            { rootTitle: 'Market' },
            createElement(MarketTab, { view, t: (key) => key }),
          ),
        ),
      )
      await act(async () => marketButton(host, '[data-market-pin]').click())
      await act(async () => host.querySelector<HTMLButtonElement>('.plugins-page-card-title')?.click())
      expect(document.querySelector('[data-push-surface] [data-testid="market-details"]')).toBeTruthy()
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      const combo = document.querySelector('[data-testid="market-version-picker"] [role="combobox"]')!
      await act(async () => combo.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
      const list = document.getElementById(combo.getAttribute('aria-controls')!)!
      await act(async () => list.querySelectorAll<HTMLElement>('[role="option"]')[3]?.click())
      expect(host.querySelector('article')?.getAttribute('data-plugin-version')).toBe('2.0.0')
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="market-back"]')?.click())
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="market-updates"]')?.click())
      expect(host.querySelectorAll('[data-testid="market-card"]')).toHaveLength(1)
      expect(
        host.querySelector('[data-testid="market-list"] article')?.getAttribute('data-plugin-version'),
      ).toBe('1.10.0')
      expect(host.querySelector('[data-testid="channel-suite-card"]')).toBeNull()
      expect(host.querySelector('[data-testid="market-favorites"]')?.textContent).toContain('(1)')
      await act(async () => host.querySelector<HTMLButtonElement>('.plugins-page-card-title')?.click())
      const picker = document.querySelector('[data-testid="market-version-picker"] [role="combobox"]')!
      await act(async () => picker.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
      const options = document.getElementById(picker.getAttribute('aria-controls')!)!
      const currentOption = [...options.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (option) => option.textContent === 'v1.0.0',
      )
      expect(currentOption).toBeDefined()
      await act(async () => currentOption?.click())
      expect(document.querySelector('[data-testid="market-check"]')).toBeNull()
      expect(document.querySelector('.market-detail-note')?.textContent).toContain(
        'community.installedCurrent',
      )
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="market-back"]')?.click())
      expect(
        host.querySelector('[data-testid="market-list"] article')?.getAttribute('data-plugin-version'),
      ).toBe('1.10.0')
      await act(async () => marketButton(host, '[data-testid="market-undo"]').click())
      expect(host.querySelector('[data-market-pin]')?.getAttribute('aria-pressed')).toBe('false')
      expect(host.querySelector('[data-testid="market-list"]')?.textContent).toContain('1.10.0')
      view.state.installed = [{ ...current, version: '1.10.0' }]
      await act(async () =>
        root.render(
          createElement(
            PushStack,
            { rootTitle: 'Market' },
            createElement(MarketTab, { view, t: (key) => key }),
          ),
        ),
      )
      expect(host.querySelector('[data-testid="market-card"]')).toBeNull()
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="market-updates"]')?.click())
      const updated = host.querySelector('[data-testid="market-card"]')!
      expect(updated.getAttribute('data-plugin-version')).toBe('1.10.0')
      expect(updated.textContent).toContain('market.installed')
    } finally {
      storage.mockRestore()
      await act(async () => root.unmount())
    }
  })

  it('retries the exact update checked from details even when a newer version is available', async () => {
    const item = channelCatalogEntry('versions', 'Plugin', '1')
    const release = (version: string) => ({
      ...item,
      version,
      source: { ...item.source, ref: `npm:${item.id}@${version}` },
    })
    const { view } = createMarketHarness({
      catalog: [item, release('1.2.0'), release('1.10.0')],
      installed: [{ ...item, trusted: true, desired: 'enabled', actual: 'running', blockers: [] }],
    })
    const check = vi.fn()
    Object.assign(view, {
      primaryAction: (row: PackageCatalogDescriptor) => ({
        disabled: false,
        run: () => check(row.source.ref),
      }),
      inspectFailure: () =>
        check.mock.calls.length ? { code: 'E_TIMEOUT', message: 'timed out' } : undefined,
    })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () =>
        root.render(
          createElement(
            PushStack,
            { rootTitle: 'Market' },
            createElement(MarketTab, { view, t: (key) => key }),
          ),
        ),
      )
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="market-updates"]')?.click())
      await act(async () => host.querySelector<HTMLButtonElement>('.plugins-page-card-title')?.click())
      expect(document.querySelector('[data-push-surface] [data-testid="market-details"]')).toBeTruthy()
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      const combo = document.querySelector('[data-testid="market-version-picker"] [role="combobox"]')!
      await act(async () => combo.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
      const options = document.getElementById(combo.getAttribute('aria-controls')!)!
      const target = [...options.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (option) => option.textContent === 'v1.2.0',
      )
      await act(async () => target?.click())
      await act(async () =>
        document.querySelector<HTMLButtonElement>('[data-testid="market-check"]')?.click(),
      )
      expect(check).toHaveBeenCalledWith(release('1.2.0').source.ref)
      const retry = host.querySelector<HTMLButtonElement>('[data-testid="market-install-retry"]')
      expect(retry).not.toBeNull()
      await act(async () => retry?.click())
      expect(check.mock.calls).toEqual([[release('1.2.0').source.ref], [release('1.2.0').source.ref]])
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it('keeps a failed catalog check and its retry with the source that initiated it', async () => {
    const item = channelCatalogEntry('retry', 'Plugin', '1')
    const local: PackageCatalogDescriptor = {
      ...item,
      source: { type: 'file', ref: 'file:/tmp/retry' },
      presentation: { origin: 'local-source', rows: [] },
    }
    const { view } = createMarketHarness({ catalog: [item, local] })
    const failure = vi.fn(() => undefined as { code: string; message: string } | undefined)
    Object.assign(view, { inspectFailure: failure })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      const render = () =>
        root.render(
          createElement(
            PushStack,
            { rootTitle: 'Market' },
            createElement(MarketTab, { view, t: (key) => key }),
          ),
        )
      await act(async () => render())
      const cards = host.querySelectorAll<HTMLElement>('[data-testid="market-card"]')
      expect(cards).toHaveLength(2)
      await act(async () =>
        cards[1]?.querySelector<HTMLButtonElement>('[data-testid="market-install"]')?.click(),
      )
      failure.mockReturnValue({ code: 'E_TIMEOUT', message: 'timed out' })
      await act(async () => render())
      expect(cards[0]?.querySelector('[data-testid="market-install-retry"]')).toBeNull()
      expect(cards[1]?.querySelector('[data-testid="market-install-retry"]')).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('rechecks inventory after a failed overview even when the catalog recovered', async () => {
    const { view, refresh } = createMarketHarness({})
    view.state.inventoryAuthoritative = false
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const render = () =>
      act(async () =>
        root.render(
          createElement(
            PushStack,
            { rootTitle: 'Market' },
            createElement(MarketTab, { view, t: (key) => key }),
          ),
        ),
      )
    try {
      await render()
      const updates = host.querySelector<HTMLButtonElement>('[data-testid="market-updates"]')!
      await act(async () => updates.click())
      expect(host.textContent).not.toContain('market.noUpdates')
      expect(updates.textContent).not.toContain('0')
      expect(host.textContent).toContain('market.inventoryFailed')
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[data-testid="market-catalog-retry"]')?.click(),
      )
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(view.loadCatalog).not.toHaveBeenCalled()
      view.state.inventoryAuthoritative = true
      await render()
      expect(host.textContent).not.toContain('market.inventoryFailed')
      expect(updates.textContent).toContain('0')
      expect(host.textContent).toContain('market.noUpdates')
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('keeps an incomplete catalog from claiming no updates and offers to reload it', async () => {
    const { view } = createMarketHarness({})
    view.state.connection = 'offline'
    view.state.error = { code: 'CATALOG_ERROR', message: 'Read failed' }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () =>
        root.render(
          createElement(
            PushStack,
            { rootTitle: 'Market' },
            createElement(MarketTab, { view, t: (key) => key }),
          ),
        ),
      )
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="market-updates"]')?.click())
      expect(host.textContent).not.toContain('market.noUpdates')
      expect(host.textContent).toContain('market.catalogFailed')
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[data-testid="market-catalog-retry"]')?.click(),
      )
      expect(view.loadCatalog).toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('does not report zero updates while community discovery has failed', async () => {
    const { view } = createMarketHarness({
      community: {
        state: 'failed',
        error: 'network',
        lastSuccessAt: null,
        nextAttemptAt: null,
        totalReported: 0,
        items: [],
      },
    })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () =>
        root.render(
          createElement(
            PushStack,
            { rootTitle: 'Market' },
            createElement(MarketTab, { view, t: (key) => key }),
          ),
        ),
      )
      const button = host.querySelector<HTMLButtonElement>('[data-testid="market-updates"]')!
      await act(async () => button.click())
      expect(button.textContent).not.toContain('0')
      expect(host.textContent).not.toContain('market.noUpdates')
      expect(host.textContent).toContain('community.loadFailed')
    } finally {
      await act(async () => root.unmount())
    }
  })
})
