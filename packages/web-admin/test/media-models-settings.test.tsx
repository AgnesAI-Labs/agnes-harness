/** @vitest-environment happy-dom */
import type { ConfigAccount, ConfigSnapshot, ConfigTestResult, ModelSlotsSnapshot } from '@agnes/protocol'
import { settingsSections } from '@agnes/web-client'
import { SettingsModelPane, SettingsPage } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MediaModelsPanel, setMediaSettingsBinding } from '../src/settings/media-models.js'
import { SettingsModelExtras } from '../src/settings/model-extras.js'
import type { SideModelsClient, SideModelsCredentials } from '../src/settings/side-models/model.js'
import { registerVoiceSettingsSection } from '../src/settings/voice.js'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const roots: Root[] = []

function snapshot(accounts: ConfigAccount[] = []): ConfigSnapshot {
  return {
    profile: 'local-dev',
    effect: 'new-sessions',
    configured: accounts.length > 0,
    defaultAccountId: accounts[0]?.accountId ?? null,
    provider: null,
    revision: 1,
    accounts,
  }
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

async function waitUntil(check: () => void, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  let lastError: unknown
  while (Date.now() - start < timeoutMs) {
    try {
      check()
      return
    } catch (error) {
      lastError = error
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25))
      })
    }
  }
  throw lastError
}

describe('MediaModelsPanel 3-level hierarchy & top-level media settings tab', () => {
  afterEach(async () => {
    for (const root of roots.splice(0)) await act(async () => root.unmount())
    setMediaSettingsBinding(undefined)
    document.body.replaceChildren()
    vi.restoreAllMocks()
    document.documentElement.lang = 'zh-CN'
    history.replaceState(null, '', '/')
  })

  it('unifies auxiliary, decision, voice, image and video models inside SettingsModelPane under 专项模型 without adding a separate media tab', async () => {
    document.documentElement.lang = 'zh-CN'
    const requests = new Set<string>()
    let resolvePendingSlots: () => void = () => {}
    const pendingSlots = new Promise<void>((resolve) => {
      resolvePendingSlots = resolve
    })
    const pendingSignals: AbortSignal[] = []
    const fast = { route: 'account-chat', model: 'synthetic-fast' }
    const verifier = { route: 'account-chat', model: 'synthetic-verifier' }
    let slots: ModelSlotsSnapshot['slots'] = { fast }
    let holdSlots = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = String(input)
      requests.add(path)
      if (path === '/admin/plugins/api/context') {
        return Response.json({
          profile: 'local-dev',
          clientId: 'web-client',
          permissions: ['packages.read'],
          readOnly: false,
          authScope: 'auth.test-scope',
          features: [],
        })
      }
      if (path !== '/admin/api/model-slots') throw new Error(`Unexpected request: ${path}`)
      if (holdSlots) {
        if (init?.signal) pendingSignals.push(init.signal)
        await pendingSlots
      }
      return Response.json({ revision: 1, slots, canSave: false })
    })
    const client: SideModelsClient = {
      get: vi.fn(async () => snapshot()),
      save: vi.fn(async () => snapshot()),
      test: vi.fn(async () => ({ models: [], verified: true })),
      account: vi.fn(async () => snapshot()),
    }
    const disposeVoice = registerVoiceSettingsSection(
      {
        read: vi.fn(async () => ({
          revision: '0'.repeat(64),
          settings: {
            account: '',
            input: { enabled: false, language: '', autoSend: false, maxSeconds: 60 },
            reading: { enabled: false, voice: '', speed: 1, autoRead: false },
            conversation: { pauseSeconds: 2 },
          },
        })),
        save: vi.fn(async (settings) => ({ revision: '1'.repeat(64), settings })),
        accounts: vi.fn(async () => []),
      },
      client,
    )
    expect(settingsSections.get('media')).toBeUndefined()
    expect(settingsSections.get('voice')).toBeUndefined()

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    roots.push(root)
    await act(async () => {
      root.render(
        createElement(SettingsModelPane, {
          beforeAccounts: null,
          afterAccounts: null,
          extras: createElement(SettingsModelExtras),
        }),
      )
    })

    const group = host.querySelector('[data-testid="specialized-models-group"]')
    expect(group?.textContent).toContain('辅助模型')
    const auxiliary = host.querySelector('[data-testid="specialized-drill-auxiliary"]')
    expect(auxiliary?.getAttribute('aria-expanded')).toBe('false')
    expect([...requests]).toEqual([])

    const binding = { client, configuration: undefined, canSave: false, onSaved: vi.fn() }
    await act(async () => setMediaSettingsBinding(binding))
    expect(auxiliary?.textContent).toContain('快速：synthetic-fast · 验证：未设置')

    slots = { verifier }
    await act(async () => window.dispatchEvent(new Event('agnes:model-slots-changed')))
    expect(auxiliary?.textContent).toContain('快速：未设置 · 验证：synthetic-verifier')

    slots = { fast, verifier }
    await act(async () => {
      setMediaSettingsBinding({ ...binding, configuration: { ...snapshot(), revision: 2 } })
    })
    expect(auxiliary?.textContent).toContain('快速：synthetic-fast · 验证：synthetic-verifier')

    expect(group?.textContent).toContain('决策模型')
    expect(group?.textContent).toContain('语音模型')
    expect(group?.textContent).toContain('图像模型')
    expect(group?.textContent).toContain('视频模型')
    expect(host.textContent).toContain('专项模型')

    await act(async () => {
      ;(host.querySelector('[data-testid="specialized-drill-voice"]') as HTMLButtonElement).click()
    })
    expect(host.querySelector('[data-testid="voice-settings"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="voice-models"]')).not.toBeNull()

    holdSlots = true
    await act(async () => window.dispatchEvent(new Event('agnes:model-slots-changed')))
    expect(pendingSignals).not.toEqual([])
    expect(pendingSignals.every((signal) => !signal.aborted)).toBe(true)
    await act(async () => setMediaSettingsBinding(undefined))
    expect(pendingSignals.every((signal) => signal.aborted)).toBe(true)

    requests.clear()
    slots = { fast }
    await act(async () => {
      resolvePendingSlots()
      window.dispatchEvent(new Event('agnes:model-slots-changed'))
    })
    expect([...requests]).toEqual([])
    expect(auxiliary?.textContent).toContain('自动')
    expect(auxiliary?.textContent).not.toContain('synthetic-')

    await act(async () => disposeVoice())
  })

  it('drills through 图像与视频 > 图像模型/视频模型 > 添加与账户详情 with auto-fetch and separate saves', async () => {
    document.documentElement.lang = 'zh-CN'
    const target = { route: 'account-image', model: 'gpt-image-2' }
    const writes: unknown[] = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/context'))
        return Response.json({
          profile: 'local-dev',
          clientId: 'web-client',
          permissions: ['packages.read', 'packages.activate'],
          readOnly: false,
          authScope: 'auth.test-scope',
          features: [],
        })
      if (init?.method === 'POST') {
        writes.push(JSON.parse(String(init.body)))
        if (writes.length === 1)
          return Response.json({ error: { data: { code: 'CONFIG_APPLY_PENDING' } } }, { status: 503 })
      }
      return Response.json({
        revision: writes.length + 1,
        slots: writes.length ? {} : { image: target },
        canSave: true,
      })
    })

    const savedInputs: unknown[] = []
    const client: SideModelsClient = {
      get: vi.fn(async () => snapshot()),
      test: vi.fn(
        async (): Promise<ConfigTestResult> => ({
          verified: true,
          models: [
            { id: 'gpt-4o', name: 'gpt-4o', contextWindow: 128000, maxTokens: 8192 },
            { id: 'gpt-image-2', name: 'gpt-image-2', contextWindow: 128000, maxTokens: 8192 },
            {
              id: 'agnes-video-2.5-flash',
              name: 'agnes-video-2.5-flash',
              contextWindow: 128000,
              maxTokens: 8192,
            },
          ],
        }),
      ),
      save: vi.fn(async (input) => {
        savedInputs.push(input)
        return snapshot()
      }),
      account: vi.fn(async () => snapshot()),
    }
    const credentials: SideModelsCredentials = {
      list: vi.fn(async () => []),
      create: vi.fn(async (label) => ({
        id: 'secret://generic/11111111-1111-1111-1111-111111111111',
        label,
      })),
    }

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    roots.push(root)
    await act(async () => {
      root.render(
        createElement(
          SettingsPage,
          { routeId: 'media', title: '图像与视频' },
          createElement(MediaModelsPanel, {
            client,
            configuration: snapshot(),
            canSave: true,
            credentials,
            onSaved: vi.fn(),
          }),
        ),
      )
    })

    // Level 1: two clean entry rows (图像模型 & 视频模型).
    const imageDrill = host.querySelector('[data-testid="media-drill-image"]') as HTMLButtonElement
    const videoDrill = host.querySelector('[data-testid="media-drill-video"]') as HTMLButtonElement
    expect(imageDrill).toBeTruthy()
    expect(videoDrill).toBeTruthy()

    // Drill Level 1 -> Level 2 (图像与视频 > 图像模型).
    await act(async () => {
      imageDrill.click()
    })
    expect(host.querySelector('[data-testid="media-section-image"]')).toBeTruthy()
    expect(host.textContent).toContain('图像模型')

    const select = host.querySelector<HTMLSelectElement>('[data-testid="media-slot-image"]')
    if (!select) throw new Error('missing image selector')
    expect(select.disabled).toBe(false)
    await act(async () => {
      select.value = ''
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(host.textContent).toContain('已保存，尚未生效')
    const retry = [...host.querySelectorAll('button')].find((b) => b.textContent === '重试应用')
    expect(retry).toBeDefined()
    await act(async () => retry?.click())
    expect(writes).toEqual([
      { revision: 1, slots: {} },
      { revision: 2, slots: {} },
    ])
    expect(host.textContent).not.toContain('已保存，尚未生效')

    // Drill Level 2 -> Level 3 (图像与视频 > 图像模型 > 添加图像模型).
    await act(async () => {
      ;(host.querySelector('[data-testid="media-dedicated-add-image"]') as HTMLButtonElement).click()
    })
    const keyInput = host.querySelector('[data-testid="media-editor-apikey-image"]') as HTMLInputElement
    expect(keyInput).toBeTruthy()
    await act(async () => {
      setInputValue(keyInput, 'sk-test-image')
    })

    await waitUntil(() => {
      expect(client.test).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: 'agnes-media-image',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-test-image',
        }),
      )
      expect(host.querySelector('[data-testid="media-editor-probe-image"]')?.textContent).toContain(
        '3 个模型',
      )
    })

    await act(async () => {
      ;(host.querySelector('[data-testid="media-editor-save-image"]') as HTMLButtonElement).click()
    })

    expect(credentials.create).toHaveBeenCalledWith(expect.any(String), 'sk-test-image')
    expect(savedInputs[0]).toMatchObject({
      providerId: 'agnes-media-image',
      model: 'gpt-image-2',
      models: [
        expect.objectContaining({
          id: 'gpt-image-2',
          mediaCapabilities: ['image'],
          mediaWire: 'openai-images',
        }),
      ],
    })

    // Navigate back to Level 1 via breadcrumb, then drill into Level 2 -> Level 3 for Video.
    const rootCrumb = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '图像与视频')
    expect(rootCrumb).toBeTruthy()
    await act(async () => {
      rootCrumb?.click()
    })
    await act(async () => {
      ;(host.querySelector('[data-testid="media-drill-video"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      ;(host.querySelector('[data-testid="media-dedicated-add-video"]') as HTMLButtonElement).click()
    })
    const videoKeyInput = host.querySelector('[data-testid="media-editor-apikey-video"]') as HTMLInputElement
    await act(async () => {
      setInputValue(videoKeyInput, 'sk-test-video')
    })

    await waitUntil(() => {
      expect(host.querySelector('[data-testid="media-editor-probe-video"]')?.textContent).toContain(
        '3 个模型',
      )
    })

    await act(async () => {
      ;(host.querySelector('[data-testid="media-editor-save-video"]') as HTMLButtonElement).click()
    })

    expect(savedInputs[1]).toMatchObject({
      providerId: 'agnes-media-image',
      model: 'agnes-video-2.5-flash',
      models: [
        expect.objectContaining({
          id: 'agnes-video-2.5-flash',
          mediaCapabilities: ['video'],
          mediaWire: 'openai-videos',
        }),
      ],
    })
  })

  it('restores the Level 3 account detail page cleanly on cold deep-link reload', async () => {
    document.documentElement.lang = 'zh-CN'
    history.replaceState(
      { marker: 'video-detail' },
      '',
      '/?view=agent%2Ftest/session&settings=media/video-models/video-account&account=%20video-b%20',
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ revision: 1, slots: {}, canSave: true })),
    )

    const videoAccounts: ConfigAccount[] = [
      {
        accountId: 'video-a',
        label: 'Video A',
        providerId: 'agnes-media-image',
        route: 'account-video-a',
        baseUrl: 'https://a.example/v1',
        authType: 'api-key',
        credentialConfigured: true,
        enabled: true,
        model: 'sora-2',
        models: [
          {
            id: 'sora-2',
            name: 'sora-2',
            contextWindow: 128000,
            maxTokens: 8192,
            mediaCapabilities: ['video'],
            mediaWire: 'openai-videos',
          },
        ],
      },
      {
        accountId: 'video-b',
        label: 'Video B',
        providerId: 'agnes-media-image',
        route: 'account-video-b',
        baseUrl: 'https://b.example/v1',
        authType: 'api-key',
        credentialConfigured: true,
        enabled: true,
        model: 'agnes-video-2.5-flash',
        models: [
          {
            id: 'agnes-video-2.5-flash',
            name: 'agnes-video-2.5-flash',
            contextWindow: 128000,
            maxTokens: 8192,
            mediaCapabilities: ['video'],
            mediaWire: 'openai-videos',
          },
        ],
      },
    ]

    const client: SideModelsClient = {
      get: vi.fn(async () => snapshot(videoAccounts)),
      test: vi.fn(async () => ({ verified: true, models: [] })),
      save: vi.fn(async () => snapshot(videoAccounts)),
      account: vi.fn(async () => snapshot(videoAccounts)),
    }

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    roots.push(root)
    await act(async () => {
      root.render(
        createElement(
          SettingsPage,
          { routeId: 'media', title: '图像与视频' },
          createElement(MediaModelsPanel, {
            client,
            configuration: snapshot(videoAccounts),
            canSave: true,
            onSaved: vi.fn(),
          }),
        ),
      )
    })

    const baseUrlInput = host.querySelector('[data-testid="media-editor-baseurl-video"]') as HTMLInputElement
    expect(baseUrlInput).toBeTruthy()
    expect(baseUrlInput.value).toBe('https://b.example/v1')
    expect(window.location.search).toContain('settings=media/video-models/video-account')
    expect(window.location.search).toContain('view=agent%2Ftest/session')
    expect(new URLSearchParams(window.location.search).get('account')).toBe('video-b')
    expect(history.state).toEqual({ marker: 'video-detail' })
    const chip = () => host.querySelector<HTMLButtonElement>('.agnes-settings-chip button')
    await act(async () => chip()?.click())
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('agnes-video-2.5-flash')
    expect(chip()).not.toBeNull()
    const confirm = [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
      (button) => button.textContent === '确认移除',
    )
    expect(confirm).toBeDefined()
    await act(async () => confirm?.click())
    expect(chip()).toBeNull()
    expect(client.save).not.toHaveBeenCalled()

    // Missing account ID shows the empty fallback rather than silently loading another account.
    await act(async () => {
      root.unmount()
    })
    history.replaceState(null, '', '/?settings=media/video-models/video-account&account=missing-id')
    const emptyRoot = createRoot(host)
    roots.push(emptyRoot)
    await act(async () => {
      emptyRoot.render(
        createElement(
          SettingsPage,
          { routeId: 'media', title: '图像与视频' },
          createElement(MediaModelsPanel, {
            client,
            configuration: snapshot(videoAccounts),
            canSave: true,
            onSaved: vi.fn(),
          }),
        ),
      )
    })

    expect(host.querySelector('[data-testid="media-editor-baseurl-video"]')).toBeNull()
    expect(host.textContent).toContain('未找到对应的专用账户')
    expect(window.location.search).toContain('settings=media/video-models/video-account')
  })
})
