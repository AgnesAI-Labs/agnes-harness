/** @vitest-environment happy-dom */
import type { ConfigAccount, ConfigSnapshot, ConfigTestResult } from '@agnes/protocol'
import { settingsSections } from '@agnes/web-client'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MediaModelsPanel, setMediaSettingsBinding } from '../src/settings/media-models.js'
import type { SideModelsClient, SideModelsCredentials } from '../src/settings/side-models/model.js'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const roots: Root[] = []

function snapshot(accounts: ConfigAccount[] = []): ConfigSnapshot {
  return {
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

describe('MediaModelsPanel & top-level media settings tab', () => {
  afterEach(async () => {
    for (const root of roots.splice(0)) await act(async () => root.unmount())
    document.body.replaceChildren()
    vi.restoreAllMocks()
    document.documentElement.lang = 'zh-CN'
  })

  it('registers the media tab inside the Models & accounts group alongside 模型 and 运行配置', () => {
    const client: SideModelsClient = {
      get: vi.fn(async () => snapshot()),
      save: vi.fn(async () => snapshot()),
      test: vi.fn(async () => ({ models: [], verified: true })),
      account: vi.fn(async () => snapshot()),
    }
    setMediaSettingsBinding({
      client,
      configuration: snapshot(),
      canSave: true,
      onSaved: vi.fn(),
    })
    expect(settingsSections.get('media')).toMatchObject({
      id: 'media',
      group: 'accounts',
      order: 12,
      titleKey: 'settings-shell.page.media',
      groupTitleKey: 'settings-shell.modelNav',
      runtimeCatalog: false,
    })
  })

  it('separates image and video dedicated configs, auto-fetches models on URL+Key, and omits dev placeholder copy', async () => {
    document.documentElement.lang = 'zh-CN'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          revision: 1,
          slots: {},
          canSave: true,
        }),
      ),
    )

    const savedInputs: unknown[] = []
    const client: SideModelsClient = {
      get: vi.fn(async () => snapshot()),
      test: vi.fn(
        async (): Promise<ConfigTestResult> => ({
          verified: true,
          models: [
            { id: 'gpt-4o', name: 'gpt-4o', contextWindow: 128000, maxTokens: 8192 },
            { id: 'gpt-image-2', name: 'gpt-image-2', contextWindow: 128000, maxTokens: 8192 },
            { id: 'sora-2', name: 'sora-2', contextWindow: 128000, maxTokens: 8192 },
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
        createElement(MediaModelsPanel, {
          client,
          configuration: snapshot(),
          canSave: true,
          credentials,
          onSaved: vi.fn(),
        }),
      )
    })

    expect(host.textContent).not.toMatch(/二期|预留|Phase 2/i)
    expect(host.querySelector('[data-testid="media-section-image"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="media-section-video"]')).toBeTruthy()

    // Add a dedicated image model: fill API key, auto-fetch models, save.
    await act(async () => {
      ;(host.querySelector('[data-testid="media-dedicated-add-image"]') as HTMLButtonElement).click()
    })
    const keyInput = host.querySelector('[data-testid="media-editor-apikey-image"]') as HTMLInputElement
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
      expect(host.querySelector('[data-testid="media-editor-probe-image"]')?.textContent).toContain('3 个模型')
    })

    await act(async () => {
      ;(host.querySelector('[data-testid="media-editor-save-image"]') as HTMLButtonElement).click()
    })

    expect(credentials.create).toHaveBeenCalledWith(expect.any(String), 'sk-test-image')
    expect(savedInputs[0]).toMatchObject({
      providerId: 'agnes-media-image',
      baseUrl: 'https://api.openai.com/v1',
      credentialRef: 'secret://generic/11111111-1111-1111-1111-111111111111',
      model: 'gpt-image-2',
      models: [
        expect.objectContaining({
          id: 'gpt-image-2',
          mediaCapabilities: ['image'],
          mediaWire: 'openai-images',
        }),
      ],
    })

    // Add a dedicated video model independently.
    await act(async () => {
      ;(host.querySelector('[data-testid="media-dedicated-add-video"]') as HTMLButtonElement).click()
    })
    const videoKeyInput = host.querySelector('[data-testid="media-editor-apikey-video"]') as HTMLInputElement
    await act(async () => {
      setInputValue(videoKeyInput, 'sk-test-video')
    })

    await waitUntil(() => {
      expect(host.querySelector('[data-testid="media-editor-probe-video"]')?.textContent).toContain('3 个模型')
    })

    await act(async () => {
      ;(host.querySelector('[data-testid="media-editor-save-video"]') as HTMLButtonElement).click()
    })

    expect(savedInputs[1]).toMatchObject({
      providerId: 'agnes-media-image',
      model: 'sora-2',
      models: [
        expect.objectContaining({
          id: 'sora-2',
          mediaCapabilities: ['video'],
          mediaWire: 'openai-videos',
        }),
      ],
    })
  })
})
