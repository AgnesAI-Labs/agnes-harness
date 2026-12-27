/** @vitest-environment happy-dom */
import { PluginAdminApi } from '@agnes/web-admin/admin/plugins/api'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { PluginsPage } from '../src/pages/plugins-page.js'

vi.mock('../src/pages/plugins/resources-tab.js', () => ({
  ResourcesTab: ({ tab, canSave }: { tab: string; canSave: boolean }) =>
    createElement('output', { 'data-resource-tab': tab }, canSave ? 'usable' : 'disabled'),
}))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

it.each(['skills', 'mcp'] as const)(
  'keeps the %s controls usable while the plugin list is read again, and not without the permission',
  async (tab) => {
    const context = {
      profile: 'synthetic',
      clientId: 'web',
      permissions: ['packages.read' as const, 'packages.activate' as const],
      readOnly: false,
    }
    const inventory = { packages: [] }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}))
    const overview = vi.spyOn(PluginAdminApi, 'overview').mockResolvedValue({ context, inventory })
    vi.spyOn(PluginAdminApi, 'context').mockResolvedValue(context)
    vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
    vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
    vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
    vi.spyOn(PluginAdminApi.prototype, 'candidatesList').mockResolvedValue({ candidates: [] } as never)
    for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm'])
      document.body.append(Object.assign(document.createElement('dialog'), { id }))
    const host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    const data = { call: async () => ({}), sessionId: () => undefined, openSettings() {}, startDraft() {} }
    const selection = { tab, segment: 'installed' }
    await act(async () =>
      root?.render(createElement(PluginsPage, { context: { t: (key: string) => key, data, selection } })),
    )
    const controls = () => host.querySelector(`[data-resource-tab="${tab}"]`)?.textContent
    await vi.waitFor(() => expect(controls()).toBe('usable'))
    let answer: (() => void) | undefined
    overview.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () =>
            resolve({ context: { ...context, permissions: ['packages.read' as const] }, inventory })
        }),
    )
    await act(async () => window.dispatchEvent(new Event('agnes:plugins-invalidated')))
    await vi.waitFor(() => expect(answer).toBeDefined())
    expect(controls()).toBe('usable')
    // The finished read says the permission is gone.
    await act(async () => answer?.())
    await vi.waitFor(() => expect(controls()).toBe('disabled'))
  },
)
