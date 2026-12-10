/** @vitest-environment happy-dom */

import { createDocumentLocaleSource, UiLocaleProvider } from '@agnes/web-ui'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { PluginConfigApi } from '../src/admin/plugins/config-api.js'
import { PluginConfigPanel } from '../src/admin/plugins/config-panel.js'

it('locks a bound load to its declared row while ordinary details default to the first row', async () => {
  const entries = ['old-row', 'declared-row'].map((rowId) => ({
    rowId,
    schema: { type: 'object' },
    value: {},
    reload: 'next-session',
  }))
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (String(url).endsWith('/get')) return Response.json({ revision: 'test', entries, audit: [] })
    return Response.json({ issues: [] })
  })
  const api = new PluginConfigApi({ profile: 'local', clientId: 'browser-client' }, fetcher)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const unavailable = vi.fn()
  try {
    await act(async () => root.render(<PluginConfigPanel key="ordinary" api={api} id="one" canSave />))
    expect(host.querySelector<HTMLSelectElement>('[data-testid="plugin-config-entry"]')?.value).toBe(
      'old-row',
    )
    await act(async () =>
      root.render(
        <PluginConfigPanel
          key="declared"
          api={api}
          id="one"
          canSave
          exactRow={{ rowId: 'declared-row', isCurrent: () => true, onMissing: unavailable }}
        />,
      ),
    )
    expect(host.querySelector('[data-testid="plugin-config-exact-row"]')?.textContent).toBe('declared-row')
    expect(host.querySelector('[data-testid="plugin-config-entry"]')).toBeNull()
    expect(unavailable).not.toHaveBeenCalled()
    await act(async () =>
      root.render(
        <PluginConfigPanel
          key="missing"
          api={api}
          id="one"
          canSave
          exactRow={{ rowId: 'different-row', isCurrent: () => true, onMissing: unavailable }}
        />,
      ),
    )
    expect(unavailable).toHaveBeenCalled()
    expect(
      host.querySelector('[data-testid="plugin-config-entry"], [data-testid="plugin-config-save"]'),
    ).toBeNull()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('localizes untitled bundled Superagent schema fields in zh-CN while preserving English labels', async () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      stateDir: { type: 'string', description: 'Private directory.' },
      promptMaxChars: { type: 'integer', default: 100000, description: 'Max prompt chars.' },
      admissionContextMaxPages: { type: 'integer', default: 10, description: 'Max pages.' },
      admissionContextTimeoutMs: { type: 'integer', default: 15000, description: 'Timeout ms.' },
    },
  }
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (String(url).endsWith('/get'))
      return Response.json({
        revision: 'r1',
        entries: [
          { rowId: 'ext:superagent/main', schema, value: { stateDir: '/tmp/sa' }, reload: 'next-session' },
        ],
        audit: [],
      })
    return Response.json({ issues: [] })
  })
  const api = new PluginConfigApi({ profile: 'local', clientId: 'browser-client' }, fetcher)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousLang = document.documentElement.lang
  let docLocale: ReturnType<typeof createDocumentLocaleSource> | undefined
  try {
    document.documentElement.lang = 'zh-CN'
    const zhLocale = createDocumentLocaleSource({})
    docLocale = zhLocale
    await act(async () =>
      root.render(
        <UiLocaleProvider source={zhLocale.source}>
          <PluginConfigPanel key="zh" api={api} id="@agnes/superagent" canSave />
        </UiLocaleProvider>,
      ),
    )
    expect(host.textContent).toContain('状态存储目录')
    expect(host.textContent).toContain('提示词最大字符数')
    expect(host.textContent).toContain('研判上下文最大页数')
    expect(host.textContent).toContain('研判上下文读取超时（毫秒）')
    expect(host.textContent).toContain('存放数据库、锁文件、工作区垫片与工单目录的绝对路径')
    expect(host.textContent).not.toContain('State Dir')
    zhLocale.dispose()

    document.documentElement.lang = 'en'
    const enLocale = createDocumentLocaleSource({})
    docLocale = enLocale
    await act(async () =>
      root.render(
        <UiLocaleProvider source={enLocale.source}>
          <PluginConfigPanel key="en" api={api} id="@agnes/superagent" canSave />
        </UiLocaleProvider>,
      ),
    )
    expect(host.textContent).toContain('State Dir')
    expect(host.textContent).toContain('Prompt Max Chars')
    expect(host.textContent).toContain('Private directory.')
  } finally {
    docLocale?.dispose()
    document.documentElement.lang = previousLang
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
