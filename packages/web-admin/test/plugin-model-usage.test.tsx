/** @vitest-environment happy-dom */
import type { PackageModelUsageResult } from '@agnes/protocol'
import { createRegionRenderer } from '@agnes/web-ui'
import { act } from 'react'
import { afterEach, expect, it } from 'vitest'
import { PluginModelUsage } from '../src/admin/plugins/admin/model-usage.js'
import type { PluginAdminApi } from '../src/admin/plugins/api.js'
import { pluginAdminLocaleCatalog } from '../src/admin/plugins/locales/admin.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let stop: (() => void) | undefined
afterEach(async () => {
  await act(async () => stop?.())
  document.body.replaceChildren()
})

const row = {
  route: 'gateway',
  model: 'chat-1',
  calls: 12,
  input: 30_000,
  output: 1_500,
  cacheRead: 4_000,
  cacheWrite: 0,
  usdMicros: 45_600,
  unpricedCalls: 2,
}

async function show(locale: 'en' | 'zh-CN', read: () => Promise<PackageModelUsageResult>) {
  const asked: string[] = []
  const api = {
    modelUsage(id: string) {
      asked.push(id)
      return read()
    },
  } as unknown as PluginAdminApi
  const t = (key: string, vars?: Readonly<Record<string, string | number>>) =>
    (pluginAdminLocaleCatalog[locale][key] ?? key).replace(/\{([^}]+)\}/g, (match, name: string) =>
      String(vars?.[name] ?? match),
    )
  const root = createRegionRenderer(document.body)
  stop = () => root.unmount()
  await act(async () => root.render(<PluginModelUsage api={api} id="@acme/paa" t={t} />))
  expect(asked).toEqual(['@acme/paa'])
  return document.querySelector('[data-testid="plugin-model-usage"]')?.textContent ?? ''
}

it('shows calls, tokens and cost by model, and says which calls the cost leaves out', async () => {
  const text = await show('zh-CN', async () => ({
    days: 30,
    models: [row, { ...row, model: 'local-1', calls: 3, usdMicros: 0, unpricedCalls: 3 }],
  }))
  expect(text).toContain('后台模型用量（近 30 天）')
  expect(text).toContain('gateway / chat-1')
  expect(text).toContain('12 次调用 · 输入 34,000、输出 1,500 Token · $0.0456 · 2 次费用未知')
  // A model without a price shows no amount, so an unknown cost never reads as free.
  expect(text).toContain('3 次调用 · 输入 34,000、输出 1,500 Token · 3 次费用未知')
  expect(text).not.toContain('$0.0000')
})

it('tells an unused plugin from usage that could not be read', async () => {
  expect(await show('en', async () => ({ days: 30, models: [] }))).toContain(
    'No background model calls in the last 30 days.',
  )
  await act(async () => stop?.())
  document.body.replaceChildren()
  expect(await show('en', () => Promise.reject(new Error('offline')))).toContain(
    'Background model usage could not be read.',
  )
})
