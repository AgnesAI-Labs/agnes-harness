/** @vitest-environment happy-dom */

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { MarketScreenshot, MarketShowcases } from '../src/pages/plugins/market-screenshot.js'

it.each([false, true])(
  'binds media to source, retries changed images and hides missing examples (detail %s)',
  async (detail) => {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const id = '@fixture/report'
    const props = { name: 'Report', t: (key: string) => key, detail }
    const render = async (source: string, hash?: string, attempt = 0) => {
      const example = {
        id,
        icon: 'file-text' as const,
        zh: ['整理报告', '数据', '报告'],
        en: ['Prepare a report', 'Data', 'Report'],
        gallery: [{ thumb: (hash ?? 'a').repeat(64), src: 'c'.repeat(64) }],
      }
      await act(async () =>
        root.render(
          <MarketShowcases.Provider
            value={{ byId: new Map(hash ? [[`community:${id}`, example]] : []), attempt }}
          >
            <MarketScreenshot {...props} id={`${source}:${id}`} />
          </MarketShowcases.Provider>,
        ),
      )
    }
    try {
      for (const source of ['local', 'official', 'catalog-community']) {
        await render(source, 'a')
        expect(host.childElementCount).toBe(0)
      }
      await render('community', 'a')
      const image = host.querySelector('img')
      if (!image) throw new Error('missing showcase thumbnail')
      expect(image.src).toContain('a'.repeat(64))
      await act(async () => {
        image.dispatchEvent(new Event('error'))
      })
      expect(host.querySelector('.market-scenario-prompt')?.textContent).toMatch(/整理报告|Prepare a report/)
      expect(!!host.querySelector('.market-usage button')).toBe(detail)
      await render('community', 'a')
      expect(host.querySelector('img')).toBeNull()
      await render('community', 'a', 1)
      const retry = host.querySelector('img')
      expect(retry?.src).toBe(image.src)
      await render('community', 'a', 2)
      expect(host.querySelector('img')).toBe(retry)
      await act(async () => {
        retry?.dispatchEvent(new Event('error'))
      })
      await render('community', 'b', 2)
      expect(host.querySelector('img')?.src).toContain('b'.repeat(64))
      await render('community')
      expect(host.childElementCount).toBe(0)
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  },
)
