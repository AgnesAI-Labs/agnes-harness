/** @vitest-environment happy-dom */
import { mountRegion } from '@agnes/web-ui'
import { afterEach, expect, it, vi } from 'vitest'
import {
  defaultAccountLabel,
  groupProviders,
  keyConsoleUrl,
  providerTiles,
} from '../src/settings/account-tiles.js'

const provider = (id: string, oauth = false) => ({
  id,
  label: id.toUpperCase(),
  authMethods: oauth ? ['api-key', 'oauth'] : ['api-key'],
})
const dispose: (() => void)[] = []
afterEach(() => {
  for (const stop of dispose.splice(0)) stop()
  document.body.replaceChildren()
})

it('offers Agnes AI first, then the popular providers, the relays, and folds a long remainder', () => {
  // The backend's own order is not the offer order.
  const all = [
    'xai',
    'openrouter',
    'minimax',
    'kimi-coding',
    'groq',
    'zai',
    'openai',
    'deepseek',
    'openai-compatible',
    'agnes-ai',
  ].map((id) => provider(id, id === 'openai'))
  const grouped = groupProviders(all)
  expect(grouped.popular.map((item) => item.id)).toEqual(['agnes-ai', 'deepseek', 'openai', 'zai'])
  expect(grouped.relay.map((item) => item.id)).toEqual(['openrouter'])
  expect(grouped.more.map((item) => item.id)).toEqual(['xai', 'minimax', 'kimi-coding', 'groq'])
  // A short remainder is not worth a fold.
  const few = groupProviders([provider('xai'), provider('agnes-ai'), provider('deepseek')])
  expect(few.popular.map((item) => item.id)).toEqual(['agnes-ai', 'deepseek', 'xai'])
  expect(few.more).toEqual([])

  const select = vi.fn()
  const host = document.createElement('div')
  document.body.append(host)
  dispose.push(
    mountRegion(
      host,
      providerTiles(all, (key) => key, select),
    ),
  )
  const tiles = (selector: string) =>
    [...(host.querySelector(selector)?.querySelectorAll('button') ?? [])].map((tile) => tile.dataset.provider)
  expect(tiles('[data-testid="account-gateways"]')).toEqual([
    'agnes-ai',
    'agnes-ai:international',
    'preset:llm-sg',
  ])
  expect(tiles('[data-testid="account-direct-providers"]')).toEqual(['deepseek', 'openai', 'zai'])
  expect(tiles('[data-testid="account-relays"]')).toEqual([
    'openai-compatible',
    'openrouter',
    'preset:siliconflow',
    'preset:302ai',
    'preset:aihubmix',
    'preset:volcengine-ark',
    'preset:dashscope',
  ])
  expect(host.querySelector('.account-provider-row small')).toBeNull()
  const gateways = host.querySelector('[data-testid="account-gateways"]')
  const direct = host.querySelector('[data-testid="account-direct-providers"]')
  expect(gateways?.querySelector('[data-provider="agnes-ai"]')?.getAttribute('title')).toBe(
    'accounts.agnesCnHint',
  )
  expect(gateways?.querySelector('[data-provider="agnes-ai"] .account-provider-badge')).not.toBeNull()
  expect(direct?.querySelector('[data-provider="openai"]')?.getAttribute('title')).toBe(
    'accounts.directKeyOrLoginHint',
  )
  const more = host.querySelector<HTMLElement>('[data-testid="account-more-providers"]')
  expect(more?.dataset.open).toBe('false')
  expect(more?.querySelector('.agh-disclosure-meta')?.textContent).toBe('4')
  more?.querySelector<HTMLButtonElement>('[data-provider="xai"]')?.click()
  host.querySelector<HTMLButtonElement>('[data-provider="openai-compatible"]')?.click()
  host.querySelector<HTMLButtonElement>('[data-provider="preset:siliconflow"]')?.click()
  gateways?.querySelector<HTMLButtonElement>('[data-provider="agnes-ai:international"]')?.click()
  gateways?.querySelector<HTMLButtonElement>('[data-provider="preset:llm-sg"]')?.click()
  expect(gateways?.querySelector('[data-provider="preset:llm-sg"]')?.getAttribute('title')).toBe(
    'accounts.llmSgHint',
  )
  expect(select.mock.calls).toEqual([
    ['xai'],
    ['openai-compatible'],
    ['openai-compatible', { label: 'accounts.preset.siliconflow', baseUrl: 'https://api.siliconflow.cn/v1' }],
    ['agnes-ai', { label: 'accounts.agnesInternational', baseUrl: 'https://apihub.agnes-ai.com/v1' }],
    ['openai-compatible', { label: 'accounts.llmSg', baseUrl: 'https://api.llm.sg/v1' }],
  ])
})

it('offers llm.sg only where the OpenAI-compatible form is offered', () => {
  const host = document.createElement('div')
  document.body.append(host)
  dispose.push(
    mountRegion(
      host,
      providerTiles([provider('agnes-ai')], (key) => key, vi.fn()),
    ),
  )
  expect(host.querySelector('[data-provider="preset:llm-sg"]')).toBeNull()
  expect(host.querySelector('[data-provider="agnes-ai:international"]')).not.toBeNull()
})

it('finds the key console of each gateway from its address', () => {
  expect(keyConsoleUrl('openai-compatible', 'https://api.llm.sg/v1')).toBe('https://www.llm.sg/')
  expect(keyConsoleUrl('openai-compatible', 'https://llm.sg/v1')).toBe('https://www.llm.sg/')
  expect(keyConsoleUrl('agnes-ai', 'https://api.agnes-ai.cn/v1')).toBe('https://api.agnes-ai.cn/')
  expect(keyConsoleUrl('agnes-ai', 'https://apihub.agnes-ai.com/v1')).toBe('https://apihub.agnes-ai.com/')
  // An Agnes account whose address is still being typed uses the provider's default gateway.
  expect(keyConsoleUrl('agnes-ai', 'https://')).toBe('https://api.agnes-ai.cn/')
  expect(keyConsoleUrl('agnes-ai', '')).toBe('https://api.agnes-ai.cn/')
  // A look-alike host is not the gateway.
  expect(keyConsoleUrl('openai-compatible', 'https://notllm.sg/v1')).toBeUndefined()
  expect(keyConsoleUrl('openai-compatible', 'https://api.siliconflow.cn/v1')).toBeUndefined()
  expect(keyConsoleUrl('openai', 'https://api.openai.com/v1')).toBeUndefined()
})

it('names a new account after its provider and numbers a second one', () => {
  expect(defaultAccountLabel('DeepSeek', [])).toBe('DeepSeek')
  expect(defaultAccountLabel('DeepSeek', ['DeepSeek'])).toBe('DeepSeek 2')
  expect(defaultAccountLabel('DeepSeek', ['DeepSeek', 'DeepSeek 2'])).toBe('DeepSeek 3')
  expect(defaultAccountLabel('', ['x'])).toBe('')
})

it('filters providers across direct, relay, and folded groups via live search', async () => {
  const all = [
    'agnes-ai',
    'deepseek',
    'openai',
    'openai-compatible',
    'xai',
    'minimax',
    'kimi-coding',
    'groq',
  ].map((id) => provider(id))
  const select = vi.fn()
  const host = document.createElement('div')
  document.body.append(host)
  dispose.push(
    mountRegion(
      host,
      providerTiles(all, (key) => key, select),
    ),
  )
  const search = host.querySelector<HTMLInputElement>('[data-testid="provider-search"] input')
  expect(search).not.toBeNull()
  if (!search) return
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  setValue?.call(search, 'groq')
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await vi.waitFor(() => {
    expect(host.querySelector('[data-testid="account-search-results"] [data-provider="groq"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="account-gateways"]')).toBeNull()
  })
  host.querySelector<HTMLButtonElement>('[data-provider="groq"]')?.click()
  expect(select).toHaveBeenCalledWith('groq')
  setValue?.call(search, 'Ollama')
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await vi.waitFor(() => {
    expect(
      host.querySelector('[data-testid="account-search-results"] [data-provider="openai-compatible"]'),
    ).not.toBeNull()
  })
  // Pressing Escape inside a non-empty search input clears the query before bubbling to subpage Escape.
  const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  search.dispatchEvent(esc)
  await vi.waitFor(() => {
    expect(search.value).toBe('')
    expect(host.querySelector('[data-testid="account-gateways"]')).not.toBeNull()
  })
  expect(esc.defaultPrevented).toBe(true)
  setValue?.call(search, 'does-not-exist')
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await vi.waitFor(() => {
    expect(host.querySelector('.account-provider-empty')?.getAttribute('role')).toBe('status')
  })
})
