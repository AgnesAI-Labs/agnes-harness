/** @vitest-environment happy-dom */

import type { PluginUiEntry } from '@agnes/protocol'
import type { Window as HappyWindow } from 'happy-dom'
import { flushSync } from 'react-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { localSidebarProjection } from '../src/backends/local-workbench-bus.js'
import { pluginUiEntries } from '../src/declarative-ui/entries.js'
import { applySettingsSectionRoute } from '../src/settings-redirects.js'
import { mountRenderedIndex, resetWebDom } from './web-dom-fixture.js'

const client = {
  status: vi.fn(async () => ({ supported: true, configured: true, running: false })),
  launch: vi.fn(async () => ({ action: 'launched' })),
  stop: vi.fn(async () => ({ action: 'stopped' })),
}

const entry: PluginUiEntry = {
  packageId: '@yuzigewmy/skypilot',
  rowId: 'ext:yuzigewmy.skypilot/main',
  integrity: `sha256-${'a'.repeat(64)}`,
  placement: 'sidebar',
  id: 'desktop-companion',
  title: { en: 'SkyPilot' },
  markdown: { en: 'Desktop companion' },
}
const companion: PluginUiEntry = { ...entry, companion: 'skypilot' }
let runtime: Awaited<ReturnType<typeof mountRenderedIndex>>
const button = () =>
  document.querySelector<HTMLButtonElement>('.sidebar-footer button[aria-label*="SkyPilot"]')
const drill = () =>
  document.querySelector<HTMLButtonElement>(
    '[data-testid="specialized-models-group"] [data-settings-drill="skypilot-models"]',
  )
const detail = () => document.querySelector('[data-testid="settings-subpage-skypilot-models"]')
const project = (...entries: PluginUiEntry[]) => pluginUiEntries.refresh(async () => ({ entries }))
const route = (event: Event) => {
  runtime.settings?.route(applySettingsSectionRoute((event as CustomEvent).detail.section))
}

async function mount() {
  pluginUiEntries.setScope(true, 'demo')
  runtime = await mountRenderedIndex()
  document.addEventListener('agnes:open-settings', route)
}

beforeEach(() => {
  ;(window as unknown as HappyWindow).happyDOM.setURL('http://127.0.0.1:4177/')
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url !== '/api/skypilot/companion') return Response.json({ revision: 1, slots: {} })
    const { service, operationId } = JSON.parse(String(init.body))
    if (service === 'skypilot.companion.status') return Response.json({ output: await client.status() })
    const output = service === 'skypilot.launch' ? await client.launch() : await client.stop()
    return Response.json({ operationId, state: 'completed', output })
  })
})

afterEach(async () => {
  document.removeEventListener('agnes:open-settings', route)
  await runtime?.dispose()
  pluginUiEntries.setScope(false, '')
  localSidebarProjection.publish(undefined)
  resetWebDom()
  history.replaceState(null, '', '/')
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it('moves only the host-bound card beside Settings and into Specialized models, and withdraws both on revocation', async () => {
  await mount()
  await project(entry)
  await vi.waitFor(() =>
    expect(document.querySelector('[data-testid="declarative-ui-sidebar-menu"]')).toBeTruthy(),
  )
  expect(button()).toBeNull()
  expect(drill()).toBeNull()
  expect(client.status).not.toHaveBeenCalled()
  await project(companion)
  await vi.waitFor(() => expect(button()?.getAttribute('aria-label')).toContain('Start SkyPilot'))
  expect([...document.querySelectorAll('.sidebar-footer button')]).toEqual([
    document.getElementById('settings'),
    button(),
  ])
  expect(document.querySelector('[data-testid="declarative-ui-sidebar-menu"]')).toBeNull()
  expect(client.launch).not.toHaveBeenCalled()
  flushSync(() => drill()?.click())
  expect(detail()?.textContent).toContain('Start SkyPilot')
  expect(location.search).toBe('?settings=model/skypilot-models')
  flushSync(() => pluginUiEntries.packageChanged(entry.packageId))
  expect(button()).toBeNull()
  expect(drill()).toBeNull()
  expect(detail()).toBeNull()
  expect(location.search).toBe('?settings=model')
})

it('opens the same model detail for unconfigured launches and restores the model page with the breadcrumb', async () => {
  client.status.mockResolvedValueOnce({ supported: true, configured: false, running: false })
  await mount()
  await project(companion)
  await vi.waitFor(() => expect(button()?.getAttribute('aria-label')).toContain('Configure SkyPilot'))
  flushSync(() => button()?.click())
  expect(client.launch).not.toHaveBeenCalled()
  expect(location.search).toBe('?settings=model/skypilot-models')
  expect(detail()?.textContent).toContain('Not set')
  flushSync(() => document.querySelector<HTMLButtonElement>('[data-testid="settings-subpage-back"]')?.click())
  expect(location.search).toBe('?settings=model')
  expect(detail()).toBeNull()
})

it('preserves a deep link until the projection loads, shares launch, focus and stop state and hides controls on cloud', async () => {
  history.replaceState(null, '', '/?settings=model/skypilot-models')
  await mount()
  await project(companion)
  await vi.waitFor(() => expect(detail()?.textContent).toContain('Start SkyPilot'))
  flushSync(() => button()?.click())
  await vi.waitFor(() => expect(detail()?.textContent).toContain('Stop SkyPilot'))
  expect(button()?.getAttribute('aria-label')).toContain('Focus SkyPilot')
  client.launch.mockResolvedValueOnce({ action: 'focused' })
  flushSync(() => button()?.click())
  expect(button()?.disabled).toBe(true)
  const stop = await vi.waitFor(() => {
    expect(client.launch).toHaveBeenCalledTimes(2)
    const target = [...(detail()?.querySelectorAll('button') ?? [])].find(
      (item) => item.textContent === 'Stop SkyPilot',
    )
    if (!target || target.disabled) throw new Error('Stop is not available yet')
    return target
  })
  flushSync(() => stop.click())
  expect(client.stop).toHaveBeenCalled()
  await vi.waitFor(() => expect(button()?.getAttribute('aria-label')).toContain('Start SkyPilot'))
  flushSync(() => localSidebarProjection.publish({ active: 'cloud', states: {} }))
  expect(button()).toBeNull()
  expect(drill()).toBeNull()
  expect(detail()).toBeNull()
})

it('retires an unavailable deep link and ignores a delayed launch result after changing profiles', async () => {
  history.replaceState(null, '', '/?settings=model/skypilot-models')
  await mount()
  await project()
  await vi.waitFor(() => expect(location.search).toBe('?settings=model'))
  await project(companion)
  await vi.waitFor(() => expect(button()?.getAttribute('aria-label')).toContain('Start SkyPilot'))
  let complete!: () => void
  client.launch.mockReturnValueOnce(
    new Promise((resolve) => {
      complete = () => resolve({ action: 'configure' })
    }),
  )
  button()?.click()
  await vi.waitFor(() => expect(button()?.disabled).toBe(true))
  flushSync(() => pluginUiEntries.setScope(true, 'other'))
  complete()
  await project(companion)
  await vi.waitFor(() => expect(button()?.getAttribute('aria-label')).toContain('Start SkyPilot'))
  expect(location.search).toBe('?settings=model')
  expect(detail()).toBeNull()
})
