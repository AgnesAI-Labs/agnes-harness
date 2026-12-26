/** @vitest-environment happy-dom */

import type { PluginUiEntry } from '@agnes/protocol'
import type { Window as HappyWindow } from 'happy-dom'
import { flushSync } from 'react-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { localSidebarProjection } from '../src/backends/local-workbench-bus.js'
import type { CompanionConfig, CompanionSave } from '../src/declarative-ui/companion-client.js'
import { pluginUiEntries } from '../src/declarative-ui/entries.js'
import { applySettingsSectionRoute } from '../src/settings-redirects.js'
import { mountRenderedIndex, resetWebDom } from './web-dom-fixture.js'

const config: CompanionConfig = {
  revision: 8,
  live: {
    wsUrl: 'wss://demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime',
    model: 'qwen3.8-omni-flash-realtime',
    voice: 'Tina',
    vadMs: 600,
    hasKey: true,
  },
  mode: 'reuse',
  reuse: { route: 'work', model: 'vision', thinking: 'low' },
  manual: {
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'manual-vision',
    reasoningEffort: 'low',
    hasKey: true,
  },
}
const client = {
  status: vi.fn(async () => ({ supported: true, configured: true, running: false })),
  launch: vi.fn(async () => ({ action: 'launched' })),
  stop: vi.fn(async () => ({ action: 'stopped' })),
  config: vi.fn(async () => config),
  catalog: vi.fn(async () => [
    { route: 'work', id: 'vision', name: 'Vision', thinkingLevels: ['low'] },
    { route: 'lab', id: 'vision', name: 'Vision', thinkingLevels: ['medium', 'high'] },
  ]),
  save: vi.fn(async (_input: CompanionSave) => ({ action: 'saved' })),
  test: vi.fn(async (_model: string) => ({ action: 'ok' })),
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

const field = (id: string) => detail()?.querySelector<HTMLInputElement | HTMLSelectElement>(`#skypilot-${id}`)
const action = (id: string) => detail()?.querySelector<HTMLButtonElement>(`#skypilot-${id}`)

function change(id: string, value: string) {
  const node = field(id)
  if (!node) throw new Error(`Missing field: ${id}`)
  flushSync(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')?.set?.call(node, value)
    node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}

async function openModels() {
  await mount()
  await project(companion)
  await vi.waitFor(() => expect(drill()).toBeTruthy())
  flushSync(() => drill()?.click())
  await vi.waitFor(() => expect(field('mode')).toBeTruthy())
}

beforeEach(() => {
  ;(window as unknown as HappyWindow).happyDOM.setURL('http://127.0.0.1:4177/')
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url !== '/api/skypilot/companion') return Response.json({ revision: 1, slots: {} })
    const { service, operationId, input } = JSON.parse(String(init.body))
    if (service === 'skypilot.companion.status') return Response.json({ output: await client.status() })
    if (service === 'skypilot.config.get') return Response.json({ output: await client.config() })
    if (service === 'skypilot.models.catalog')
      return Response.json({ output: { models: await client.catalog() } })
    const output =
      service === 'skypilot.launch'
        ? await client.launch()
        : service === 'skypilot.stop'
          ? await client.stop()
          : service === 'skypilot.config.save'
            ? await client.save(input)
            : await client.test(service.split('.').at(-1))
    return Response.json({ operationId, state: 'completed', output })
  })
})

afterEach(async () => {
  document.removeEventListener('agnes:open-settings', route)
  await runtime?.dispose()
  pluginUiEntries.setScope(false, '')
  localSidebarProjection.publish(undefined)
  resetWebDom()
  document.documentElement.lang = 'en'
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
  expect(button()?.querySelector('img')?.getAttribute('src')).toBe('/skypilot.png')
  expect(button()?.closest('.sidebar-companion')?.getAttribute('data-configured')).toBe('true')
  expect([...document.querySelectorAll('.sidebar-footer button')]).toEqual([
    document.getElementById('settings'),
    button(),
  ])
  expect(document.querySelector('[data-testid="declarative-ui-sidebar-menu"]')).toBeNull()
  expect(client.launch).not.toHaveBeenCalled()
  expect(client.config).not.toHaveBeenCalled()
  expect(client.catalog).not.toHaveBeenCalled()
  flushSync(() => drill()?.click())
  expect(detail()?.textContent).toContain('Start SkyPilot')
  expect(location.search).toBe('?settings=model/skypilot-models')
  await vi.waitFor(() => expect(field('live-key')).toBeTruthy())
  change('live-key', 'fixture-draft')
  flushSync(() => pluginUiEntries.packageChanged(entry.packageId))
  expect(button()).toBeNull()
  expect(drill()).toBeNull()
  expect(detail()).toBeNull()
  expect(location.search).toBe('?settings=model')
  await project(companion)
  await vi.waitFor(() => expect(drill()).toBeTruthy())
  flushSync(() => drill()?.click())
  await vi.waitFor(() => expect(field('live-key')?.value).toBe(''))
  expect(client.save).not.toHaveBeenCalled()
})

it('opens the same model detail for unconfigured launches and restores the model page with the breadcrumb', async () => {
  client.status.mockResolvedValueOnce({ supported: true, configured: false, running: false })
  await mount()
  await project(companion)
  await vi.waitFor(() => expect(button()?.getAttribute('aria-label')).toContain('Configure SkyPilot'))
  expect(button()?.querySelector('img')?.getAttribute('src')).toBe('/skypilot.png')
  expect(button()?.closest('.sidebar-companion')?.getAttribute('data-configured')).toBe('false')
  flushSync(() => button()?.click())
  expect(client.launch).not.toHaveBeenCalled()
  expect(location.search).toBe('?settings=model/skypilot-models')
  expect(detail()?.textContent).toContain('Not set')
  flushSync(() => document.querySelector<HTMLButtonElement>('[data-testid="settings-subpage-back"]')?.click())
  expect(location.search).toBe('?settings=model')
  expect(detail()).toBeNull()
})

it.each([
  [
    'en',
    'Unsupported',
    'SkyPilot requires the Agnes Harness desktop app on an Apple Silicon Mac running macOS 14 or later.',
  ],
  [
    'zh-CN',
    '当前环境不支持',
    'SkyPilot 需要在搭载 Apple 芯片、运行 macOS 14 或更高版本的 Mac 上，通过 Agnes Harness 桌面客户端使用。',
  ],
] as const)(
  'shows the desktop app and Apple Silicon macOS 14 requirement in %s without loading credentials or model choices',
  async (locale, tag, requirement) => {
    client.status.mockResolvedValueOnce({ supported: false, configured: false, running: false })
    await mount()
    document.documentElement.lang = locale
    await project(companion)
    await vi.waitFor(() => expect(button()?.getAttribute('aria-label')).toBe(requirement))
    expect(button()?.disabled).toBe(true)
    expect(drill()?.textContent).toContain(tag)
    window.dispatchEvent(new Event('focus'))
    expect(client.status).toHaveBeenCalledTimes(1)
    flushSync(() => drill()?.click())
    expect(detail()?.textContent).toContain(requirement)
    expect(field('live-key')).toBeNull()
    expect(client.config).not.toHaveBeenCalled()
    expect(client.catalog).not.toHaveBeenCalled()
  },
)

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

it('retains both execution drafts, saves only new keys, then refreshes the status and redacted form', async () => {
  const unconfigured = { supported: true, configured: false, running: false }
  client.status.mockResolvedValueOnce(unconfigured)
  await openModels()
  expect(field('live-provider')).toBeNull()
  expect(field('live-url')?.value).toBe(config.live.wsUrl)
  expect(field('live-url')?.getAttribute('placeholder')).toContain('WorkspaceId.cn-beijing.maas.aliyuncs.com')
  expect(field('live-key')?.value).toBe('')
  expect(field('live-key')?.type).toBe('password')
  expect(field('manual-key')).toBeNull()
  expect(field('thinking')?.value).toBe('low')
  change('reuse', JSON.stringify(['lab', 'vision']))
  expect(field('thinking')?.value).toBe('')
  change('thinking', 'high')
  change('voice', 'Serena')
  change('vad', '800')
  change('mode', 'manual')
  change('manual-model', 'new-vision')
  change('reasoning', 'medium')
  change('manual-key', 'fixture-key')
  expect(detail()?.innerHTML).not.toContain('fixture-key')
  change('mode', 'reuse')
  expect(field('thinking')?.value).toBe('high')
  change('mode', 'manual')
  expect(field('manual-model')?.value).toBe('new-vision')
  expect(field('manual-key')?.value).toBe('fixture-key')
  expect(action('test-cua')?.disabled).toBe(true)
  client.config.mockResolvedValueOnce({
    ...config,
    revision: 9,
    mode: 'manual',
    manual: { ...config.manual, model: 'new-vision', reasoningEffort: 'medium' },
  })
  let finishFocus!: () => void
  client.status.mockReturnValueOnce(
    new Promise((resolve) => {
      finishFocus = () => resolve(unconfigured)
    }),
  )
  window.dispatchEvent(new Event('focus'))
  action('save')?.click()
  await vi.waitFor(() => expect(detail()?.textContent).toContain('Settings saved'))
  finishFocus()
  expect(client.save).toHaveBeenCalledWith({
    revision: 8,
    live: { wsUrl: config.live.wsUrl, model: config.live.model, voice: 'Serena', vadMs: 800 },
    mode: 'manual',
    reuse: { route: 'lab', model: 'vision', thinking: 'high' },
    manual: {
      provider: 'openai',
      baseUrl: config.manual.baseUrl,
      model: 'new-vision',
      reasoningEffort: 'medium',
      apiKey: 'fixture-key',
    },
  })
  expect(field('manual-key')?.value).toBe('')
  await vi.waitFor(() => expect(button()?.getAttribute('aria-label')).toContain('Start SkyPilot'))
})

it('enables Live providers only on a compatible plugin and isolates provider credentials from execution', async () => {
  client.config.mockResolvedValueOnce({ ...config, live: { ...config.live, provider: 'aliyun' } })
  await openModels()
  expect(field('live-provider')?.value).toBe('aliyun')
  expect(field('live-url')?.hasAttribute('readonly')).toBe(false)
  change('live-key', 'unsaved-live')
  change('live-provider', 'gemini')
  expect(field('live-url')?.value).toBe('wss://generativelanguage.googleapis.com')
  expect(field('live-url')?.hasAttribute('readonly')).toBe(true)
  expect(field('live-model')?.value).toBe('gemini-live-1')
  expect(field('voice')?.value).toBe('Puck')
  expect(field('live-key')?.value).toBe('')
  expect(action('save')?.disabled).toBe(true)
  flushSync(() => action('clear-live')?.click())
  expect(action('save')?.disabled).toBe(false)
  change('live-provider', 'volcengine')
  expect(field('live-model')?.value).toBe('1.3.0.0')
  expect(field('voice')?.value).toBe('zh_female_vv_jupiter_bigtts')
  expect(field('vad')).toBeNull()
  expect(detail()?.textContent).toContain('microphone')
  expect(action('save')?.disabled).toBe(true)
  change('live-provider', 'aliyun')
  expect(field('live-url')?.value).toBe(config.live.wsUrl)
  expect(field('live-key')?.value).toBe('')
  expect(action('save')?.disabled).toBe(false)
  change('live-provider', 'openai')
  expect(field('live-model')?.value).toBe('gpt-realtime')
  expect(field('voice')?.value).toBe('marin')
  expect(detail()?.textContent).toContain('screenshots')
  change('live-model', 'gpt-realtime-mini')
  change('voice', 'coral')
  change('live-key', 'openai-fixture')
  expect(detail()?.innerHTML).not.toContain('openai-fixture')
  expect(action('test-live')?.disabled).toBe(true)
  action('save')?.click()
  await vi.waitFor(() => expect(client.save).toHaveBeenCalled())
  expect(client.save.mock.calls[0]?.[0].live).toEqual({
    provider: 'openai',
    wsUrl: 'wss://api.openai.com/v1/realtime',
    model: 'gpt-realtime-mini',
    voice: 'coral',
    vadMs: 600,
    apiKey: 'openai-fixture',
  })
  expect(client.save.mock.calls[0]?.[0].reuse).toEqual(config.reuse)
  expect(client.save.mock.calls[0]?.[0].manual).not.toHaveProperty('apiKey')
})

it('restores each saved provider without submitting other profiles or retyping their keys', async () => {
  const live = { ...config.live, provider: 'aliyun' } as const
  const gemini = {
    provider: 'gemini',
    wsUrl: 'wss://generativelanguage.googleapis.com',
    model: 'gemini-live-1',
    voice: 'Aoede',
    vadMs: 820,
    hasKey: true,
  } as const
  const manual = {
    ...config.manual,
    provider: 'aliyun',
    baseUrl: 'https://example.test/v1',
    model: 'vision-2',
    reasoningEffort: 'high',
  } as const
  client.config.mockResolvedValueOnce({
    ...config,
    live,
    mode: 'manual',
    profiles: { live: [gemini], manual: [manual] },
  })
  await openModels()
  const names = field('live-provider')?.textContent
  expect(names).not.toMatch(/preview/i)
  expect(names).toContain('1 frame')
  expect(names).toContain('no text')
  expect(names).toContain('on-demand screenshots')
  change('live-provider', 'volcengine')
  expect(action('clear-live')).toBeNull()
  expect(field('live-key')?.getAttribute('placeholder')).not.toContain('Saved')
  expect(action('save')?.disabled).toBe(true)
  change('live-key', 'do-not-forward')
  change('live-provider', 'gemini')
  expect(field('live-key')?.value).toBe('')
  expect(field('live-key')?.getAttribute('placeholder')).toContain('Saved')
  expect(field('voice')?.value).toBe('Aoede')
  expect(field('vad')?.value).toBe('820')
  change('live-provider', 'aliyun')
  expect(field('live-url')?.value).toBe(config.live.wsUrl)
  expect(field('voice')?.value).toBe('Tina')
  change('live-provider', 'gemini')
  change('provider', 'aliyun')
  expect(field('manual-url')?.value).toBe(manual.baseUrl)
  expect(field('manual-model')?.value).toBe(manual.model)
  expect(field('reasoning')?.value).toBe('high')
  expect(field('manual-key')?.getAttribute('placeholder')).toContain('Saved')
  change('manual-url', `${manual.baseUrl}/other`)
  expect(action('save')?.disabled).toBe(true)
  change('provider', 'openai')
  expect(field('manual-model')?.value).toBe(config.manual.model)
  change('provider', 'aliyun')
  expect(action('save')?.disabled).toBe(false)
  action('save')?.click()
  const { hasKey: liveKey, ...voice } = gemini
  const { hasKey: manualKey, ...execution } = manual
  await vi.waitFor(() =>
    expect(client.save).toHaveBeenCalledWith({
      revision: config.revision,
      mode: 'manual',
      live: voice,
      manual: execution,
      reuse: config.reuse,
    }),
  )
})

it('never carries a typed or saved key to a new target and supports explicit removal', async () => {
  await openModels()
  change('live-key', 'old-live')
  const wsUrl = 'wss://space.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime'
  change('live-url', wsUrl)
  expect(field('live-key')?.value).toBe('')
  expect(action('save')?.disabled).toBe(true)
  change('live-key', 'new-live')
  change('mode', 'manual')
  change('manual-model', '')
  expect(action('save')?.disabled).toBe(true)
  expect(field('manual-model')?.getAttribute('aria-invalid')).toBe('true')
  change('manual-key', 'old-manual')
  expect(action('save')?.disabled).toBe(true)
  change('manual-model', config.manual.model)
  change('provider', 'aliyun')
  expect(field('manual-url')?.value).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1')
  expect(field('manual-key')?.value).toBe('')
  change('manual-key', 'new-manual')
  change('manual-url', 'https://example.test/v1')
  expect(field('manual-key')?.value).toBe('')
  change('provider', 'gemini')
  expect(field('manual-url')?.value).toBe('https://generativelanguage.googleapis.com')
  expect(action('save')?.disabled).toBe(true)
  flushSync(() => action('clear-manual')?.click())
  action('save')?.click()
  await vi.waitFor(() => expect(client.save).toHaveBeenCalled())
  const input = client.save.mock.calls[0]?.[0]
  expect(input?.live).toMatchObject({ wsUrl, apiKey: 'new-live' })
  expect(input?.manual).toMatchObject({ provider: 'gemini', apiKey: '' })
})

it('keeps a failed draft until explicit reload, without silently overwriting a newer revision', async () => {
  await openModels()
  client.save.mockResolvedValueOnce({ action: 'invalid' }).mockResolvedValueOnce({ action: 'conflict' })
  change('voice', 'Cherry')
  action('save')?.click()
  await vi.waitFor(() => expect(detail()?.textContent).toContain('Check the model settings'))
  expect(field('voice')?.value).toBe('Cherry')
  change('voice', 'Serena')
  action('save')?.click()
  await vi.waitFor(() => expect(detail()?.textContent).toContain('changed elsewhere'))
  expect(action('save')?.disabled).toBe(true)
  expect(field('voice')?.value).toBe('Serena')
  client.config.mockResolvedValueOnce({ ...config, revision: 12 })
  action('reload')?.click()
  await vi.waitFor(() => expect(field('voice')?.value).toBe('Tina'))
  change('voice', 'New')
  action('save')?.click()
  await vi.waitFor(() =>
    expect(client.save).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 12 })),
  )
})

it('tests saved voice and execution models and shows safe feedback for each result', async () => {
  await openModels()
  action('test-live')?.click()
  await vi.waitFor(() => expect(detail()?.textContent).toContain('Voice connection succeeded'))
  expect(client.test).toHaveBeenCalledWith('live')
  client.test.mockResolvedValueOnce({ action: 'unconfigured' }).mockResolvedValueOnce({ action: 'failed' })
  action('test-cua')?.click()
  await vi.waitFor(() => expect(detail()?.textContent).toContain('Configure the execution model'))
  expect(client.test).toHaveBeenCalledWith('cua')
  action('test-cua')?.click()
  await vi.waitFor(() => expect(detail()?.textContent).toContain('Execution connection failed'))
  for (const [code, message] of [
    ['approval-required', 'Complete approval and try again'],
    ['running', 'Operation in progress'],
    ['refused', 'Request refused'],
    ['unknown', 'Result unconfirmed'],
  ]) {
    client.test.mockRejectedValueOnce(new Error(code))
    action('test-live')?.click()
    await vi.waitFor(() => expect(detail()?.textContent).toContain(message))
  }
  client.test.mockRejectedValueOnce(new Error('secret-from-transport'))
  action('test-live')?.click()
  await vi.waitFor(() => expect(detail()?.textContent).toContain('Unavailable'))
  expect(detail()?.textContent).not.toContain('secret-from-transport')
})

it('keeps manual configuration available when the AGH model catalog is unavailable', async () => {
  client.catalog.mockRejectedValueOnce(new Error('secret-from-account'))
  await openModels()
  expect(detail()?.textContent).not.toContain('secret-from-account')
  expect(field('reuse')?.disabled).toBe(true)
  expect(detail()?.textContent).toContain('Could not load AGH models')
  change('mode', 'manual')
  expect(field('manual-model')?.value).toBe('manual-vision')
})

it('allows partial setup, labels the empty workspace and rejects invalid realtime settings in Chinese', async () => {
  client.config.mockResolvedValueOnce({
    ...config,
    live: { ...config.live, wsUrl: '', hasKey: false },
    manual: { ...config.manual, hasKey: false },
  })
  await mount()
  document.documentElement.lang = 'zh-CN'
  await project(companion)
  await vi.waitFor(() => expect(drill()).toBeTruthy())
  flushSync(() => drill()?.click())
  await vi.waitFor(() => expect(field('live-url')?.value).toBe(''))
  expect(detail()?.textContent).toContain('百炼业务空间 WSS 地址')
  expect(detail()?.textContent).toContain('测试连接')
  expect(action('clear-live')).toBeNull()
  change('live-model', 'other-model')
  expect(action('save')?.disabled).toBe(true)
  expect(field('live-model')?.getAttribute('aria-invalid')).toBe('true')
  change('live-model', config.live.model)
  change('live-url', 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime')
  expect(action('save')?.disabled).toBe(true)
  change('live-url', '')
  change('vad', '100')
  expect(action('save')?.disabled).toBe(true)
  expect(field('vad')?.getAttribute('aria-invalid')).toBe('true')
  change('vad', '450')
  change('voice', ' ')
  expect(action('save')?.disabled).toBe(true)
  expect(field('voice')?.getAttribute('aria-invalid')).toBe('true')
  change('voice', 'Tina')
  change('reuse', JSON.stringify(['lab', 'vision']))
  action('save')?.click()
  await vi.waitFor(() => expect(detail()?.textContent).toContain('设置已保存'))
  expect(client.save.mock.calls[0]?.[0].live).toEqual({
    wsUrl: '',
    model: config.live.model,
    voice: 'Tina',
    vadMs: 450,
  })
  expect(client.save.mock.calls[0]?.[0].manual).not.toHaveProperty('apiKey')
})

it('retries failed reads and drops a pending config response on a profile switch', async () => {
  client.config.mockRejectedValueOnce(new Error('private-config-error'))
  let resolveConfig!: (value: CompanionConfig) => void
  client.config.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveConfig = resolve
    }),
  )
  await mount()
  await project(companion)
  await vi.waitFor(() => expect(drill()).toBeTruthy())
  flushSync(() => drill()?.click())
  const retry = await vi.waitFor(() => {
    const node = detail()?.querySelector<HTMLButtonElement>('[data-testid="loadable-retry"]')
    if (!node) throw new Error('No retry action')
    return node
  })
  expect(detail()?.textContent).not.toContain('private-config-error')
  flushSync(() => retry.click())
  await vi.waitFor(() => expect(client.config).toHaveBeenCalledTimes(2))
  flushSync(() => pluginUiEntries.setScope(true, 'other'))
  await project(companion)
  await vi.waitFor(() => expect(drill()).toBeTruthy())
  flushSync(() => drill()?.click())
  resolveConfig({ ...config, live: { ...config.live, voice: 'Private voice' } })
  await vi.waitFor(() => expect(field('voice')?.value).toBe('Tina'))
  expect(detail()?.innerHTML).not.toContain('Private voice')
})

it('offers reuse thinking off only from the selected catalog entry and surfaces unavailable saved levels', async () => {
  client.config.mockResolvedValueOnce({
    ...config,
    reuse: { route: 'work', model: 'vision', thinking: 'off' },
  })
  client.catalog.mockResolvedValueOnce([
    { route: 'work', id: 'vision', name: 'Vision', thinkingLevels: ['off', 'low'] },
    { route: 'lab', id: 'vision', name: 'Vision', thinkingLevels: ['minimal', 'medium', 'high'] },
  ])
  await openModels()
  const notes = [...(detail()?.querySelectorAll('.agnes-settings-note') ?? [])].map((n) => n.textContent)
  expect(
    notes.filter((n) =>
      n?.includes('Choose a fast model that supports images and tool calls. If available, turn off thinking'),
    ),
  ).toHaveLength(1)

  const options = () =>
    [...(detail()?.querySelectorAll<HTMLOptionElement>('#skypilot-thinking option') ?? [])].map((o) => ({
      value: o.value,
      label: o.textContent,
      disabled: o.disabled,
    }))
  expect(options()).toEqual([
    { value: '', label: 'Default', disabled: false },
    { value: 'off', label: 'Thinking off', disabled: false },
    { value: 'low', label: 'low', disabled: false },
  ])
  expect(field('thinking')?.value).toBe('off')

  // Switching route with same model ID resets thinking to default "" and does not translate minimal to off
  change('reuse', JSON.stringify(['lab', 'vision']))
  expect(field('thinking')?.value).toBe('')
  expect(options().map((o) => o.label)).toEqual(['Default', 'minimal', 'medium', 'high'])

  // Reloading when previously saved off was removed from the selected catalog entry shows disabled unavailable option
  document.documentElement.lang = 'zh-CN'
  client.config.mockResolvedValueOnce({
    ...config,
    reuse: { route: 'work', model: 'vision', thinking: 'off' },
  })
  client.catalog.mockResolvedValueOnce([
    { route: 'work', id: 'vision', name: 'Vision', thinkingLevels: ['low'] },
  ])
  flushSync(() => action('reload')?.click())
  await vi.waitFor(() => expect(field('thinking')?.value).toBe('off'))
  expect(options()).toEqual([
    { value: '', label: '默认', disabled: false },
    { value: 'off', label: '关闭思考（当前不可用）', disabled: true },
    { value: 'low', label: 'low', disabled: false },
  ])
  expect(field('thinking')?.getAttribute('aria-invalid')).toBe('true')
  expect(detail()?.textContent).toContain('当前模型已不提供此档位，请选择默认或其他可用档位。')
  expect(
    [...(detail()?.querySelectorAll('.agnes-settings-note') ?? [])].filter((n) =>
      n.textContent?.includes('建议选择响应快、支持图片和工具调用的执行模型'),
    ),
  ).toHaveLength(1)
  change('voice', 'Serena')
  expect(action('save')?.disabled).toBe(true)
  change('thinking', '')
  expect(action('save')?.disabled).toBe(false)
})

it('offers manual off only for an advertised endpoint and model pair', async () => {
  const manualOffTargets = [
    {
      baseUrls: ['https://api.deepseek.com/', 'https://api.deepseek.com/v1'],
      models: ['deepseek-flash'],
    },
    {
      baseUrls: ['https://api.openai.com', 'https://api.openai.com/v1'],
      models: ['gpt-5.4', 'gpt-5.4-mini'],
    },
  ]
  const reasoningOptions = () =>
    [...(detail()?.querySelectorAll<HTMLOptionElement>('#skypilot-reasoning option') ?? [])].map((o) => ({
      value: o.value,
      label: o.textContent,
      disabled: o.disabled,
    }))

  // 1. Legacy plugin without manualOffTargets offers only low/medium/high even for DeepSeek
  client.config.mockResolvedValueOnce({
    ...config,
    mode: 'manual',
    manual: {
      provider: 'openai',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
      reasoningEffort: 'low',
      hasKey: true,
    },
  })
  await openModels()
  expect(reasoningOptions().map((o) => o.value)).toEqual(['low', 'medium', 'high'])

  // 2. New plugin with manualOffTargets
  client.config.mockResolvedValueOnce({
    ...config,
    mode: 'manual',
    manualOffTargets,
    manual: {
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'deepseek-flash',
      reasoningEffort: 'low',
      hasKey: true,
    },
  })
  flushSync(() => action('reload')?.click())
  await vi.waitFor(() => expect(field('manual-model')?.value).toBe('deepseek-flash'))
  // Cross-target mismatch does not offer off and shows neutral unconfirmed hint
  expect(reasoningOptions().map((o) => o.value)).toEqual(['low', 'medium', 'high'])
  expect(detail()?.textContent).toContain('Thinking off is not yet confirmed for this URL and model.')

  // Matching single entry (with trailing slash and whitespace) offers Thinking off
  change('manual-url', 'https://api.deepseek.com/')
  change('manual-key', 'ds-key')
  change('manual-model', '  deepseek-flash  ')
  expect(reasoningOptions()).toEqual([
    { value: 'low', label: 'Low', disabled: false },
    { value: 'medium', label: 'Medium', disabled: false },
    { value: 'high', label: 'High', disabled: false },
    { value: 'off', label: 'Thinking off', disabled: false },
  ])
  change('reasoning', 'off')
  expect(action('save')?.disabled).toBe(false)

  // Editing away keeps off as disabled selected option, blocks save without WSS/HTTPS error, and blocks reuse switch
  change('manual-model', 'deepseek-unknown')
  expect(field('reasoning')?.value).toBe('off')
  expect(reasoningOptions().find((o) => o.value === 'off')).toEqual({
    value: 'off',
    label: 'Thinking off',
    disabled: true,
  })
  expect(field('reasoning')?.getAttribute('aria-invalid')).toBe('true')
  expect(detail()?.textContent).toContain('Thinking off is not confirmed for this URL and model.')
  expect(detail()?.textContent).not.toContain('Check the workspace WSS and manual HTTPS URLs')
  expect(action('save')?.disabled).toBe(true)

  change('mode', 'reuse')
  expect(action('save')?.disabled).toBe(true)
  expect(detail()?.textContent).toContain('Return to manual setup to change Thinking off or reload settings.')

  // Restoring the matching model re-enables save and strips manualOffTargets from client.save
  change('mode', 'manual')
  change('manual-model', 'deepseek-flash')
  expect(field('reasoning')?.getAttribute('aria-invalid')).not.toBe('true')
  expect(action('save')?.disabled).toBe(false)

  // Bailian and Gemini show provider-specific hints and never offer off
  change('provider', 'aliyun')
  expect(reasoningOptions().map((o) => o.value)).toEqual(['low', 'medium', 'high'])
  expect(detail()?.textContent).toContain('Bailian requests already try to disable thinking by default')
  change('provider', 'gemini')
  expect(reasoningOptions().map((o) => o.value)).toEqual(['low', 'medium', 'high'])
  expect(detail()?.textContent).toContain(
    'The current Gemini execution endpoint does not use this effort setting.',
  )

  change('provider', 'openai')
  change('manual-url', 'https://api.deepseek.com')
  change('manual-model', 'deepseek-flash')
  change('manual-key', 'ds-key')
  change('reasoning', 'off')
  client.config.mockResolvedValueOnce({
    ...config,
    revision: 9,
    mode: 'manual',
    manualOffTargets: [],
    manual: {
      provider: 'openai',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
      reasoningEffort: 'off',
      hasKey: true,
    },
  })
  action('save')?.click()
  await vi.waitFor(() => expect(client.save).toHaveBeenCalledTimes(1))
  const savedPayload = client.save.mock.calls[0]?.[0]
  expect(savedPayload).not.toHaveProperty('manualOffTargets')
  expect(savedPayload?.manual).toMatchObject({
    provider: 'openai',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    reasoningEffort: 'off',
  })

  // Unchanged previously saved manual off whose target was later removed still allows saving reuse mode
  await vi.waitFor(() => expect(detail()?.textContent).toContain('Settings saved'))
  expect(field('reasoning')?.value).toBe('off')
  change('mode', 'reuse')
  expect(action('save')?.disabled).toBe(false)
})
