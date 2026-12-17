/** @vitest-environment happy-dom */

import { act } from 'react'
import { expect, it, vi } from 'vitest'
import type { FusionView } from '../src/app/fusion-composer.js'
import { mountRenderedIndex, resetWebDom } from './web-dom-fixture.js'

function control<T extends HTMLElement = HTMLElement>(selector: string): T {
  const element = document.querySelector<T>(selector)
  if (!element) throw new Error(`Missing control ${selector}`)
  return element
}

it('shows Fusion with the resolved roles and a compact read-only trigger', async ({ onTestFinished }) => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ sessions: [], channels: [] }))
  const select = vi.fn(async () => true)
  const runtime = await mountRenderedIndex({ composer: { onModelSelect: select } })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(async () => {
    try {
      await act(async () => {
        await runtime.dispose()
      })
    } finally {
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
      localStorage.clear()
      resetWebDom()
    }
  })
  const planner = {
    route: 'first',
    model: 'alpha',
    selector: 'first/alpha',
    canonicalId: 'alpha',
    defaultThinking: 'high' as const,
    supportedThinking: ['low', 'medium', 'high', 'xhigh'] as const,
  }
  const worker = {
    route: 'second',
    model: 'beta',
    selector: 'second/beta',
    canonicalId: 'beta',
    defaultThinking: null,
    supportedThinking: [] as const,
  }
  const choose = vi.fn()
  const chooseThinking = vi.fn()
  const choices = [
    { route: 'second', id: 'beta', label: 'Model 0' },
    { route: 'first', id: 'alpha', label: 'Model 1' },
  ]
  const paint = (fusion: FusionView, options = choices) => {
    const model = {
      accessibleName: 'Current model',
      label: 'model-a',
      selected: { route: 'local', id: 'model-a' },
      disabled: false,
      pending: false,
      options,
      fusion,
    }
    runtime.composer?.render({
      cancel: { disabled: true, hidden: true, label: 'Stop' },
      connected: true,
      configured: true,
      hasSession: true,
      hint: { kind: 'shortcut', text: '' },
      input: { disabled: false, placeholder: 'Ask' },
      loading: false,
      model,
      permission: { disabled: false, pending: false, selected: 'workspace' },
      sending: false,
      send: { disabled: false, label: 'Send', mode: 'idle', title: 'Send' },
      stopping: false,
      usage: undefined,
      workspace: { disabled: false, label: 'agnes', title: '/workspace/agnes' },
    })
  }
  let active = false
  const draft: Extract<FusionView, { kind: 'draft' }> = {
    kind: 'draft',
    active: false,
    loading: false,
    choices: {},
    models: [planner, { ...planner, selector: 'mirror/alpha' }, worker],
    pair: { planner, worker, mode: { planner: 'auto', worker: 'auto' } },
    choose,
    chooseThinking,
    toggle: () => {
      active = !active
      paint({ ...draft, active })
    },
    retry: vi.fn(),
  }
  const click = (selector: string) => act(async () => control(selector).click())
  const press = async (element: Element, key: string) => {
    await act(async () => {
      element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
  }
  await act(async () => paint(draft))
  expect(document.querySelectorAll('.model-field button')).toHaveLength(1)
  expect(document.querySelector('[data-testid="fusion-toggle"]')).toBeNull()
  await click('#model')
  expect(document.querySelector('#model-picker-fusion [data-fusion-title]')?.textContent).toBe('Fusion')
  expect(document.querySelector('#model-picker-fusion .fusion-row-pair')?.textContent).toBe('alpha → beta')
  expect(document.querySelector('#model-listbox .model-picker-group-title')).toBeNull()
  expect(document.querySelector('#model-picker-option-0')?.getAttribute('title')).toContain('second/beta')
  // First-time selection enables Fusion and immediately opens Planner/Worker configuration.
  await click('[data-testid="fusion-toggle"]')
  expect(document.querySelector('#model [data-model-label]')?.textContent).toBe('Fusion')
  expect(document.querySelector('#model [data-model-level]')?.textContent).toBe('alpha → beta')
  expect(document.querySelector('#model')?.getAttribute('aria-label')).toContain('second/beta')
  const panel = control('#model-picker-popover #fusion-models')
  expect(document.querySelector('#model-listbox')?.closest('[hidden]')).not.toBeNull()
  expect(Array.from(panel.querySelectorAll('strong'), (node) => node.textContent)).toEqual([
    'Planner',
    'Worker',
  ])
  const plannerThinking = document.querySelector('[data-testid="fusion-planner-thinking"]')
  const workerThinking = document.querySelector('[data-testid="fusion-worker-thinking"]')
  expect(document.querySelector('[data-testid="fusion-planner-thinking-value"]')?.textContent).toContain(
    'Auto →',
  )
  expect(document.querySelector('[data-testid="fusion-worker-thinking-value"]')?.textContent).toBe(
    'Not supported',
  )
  expect(workerThinking?.getAttribute('data-disabled')).toBe('true')
  expect(workerThinking?.querySelector<HTMLInputElement>('input[type="range"]')?.disabled).toBe(true)
  await click('[data-testid="fusion-planner-thinking-step-medium"]')
  expect(chooseThinking).toHaveBeenCalledWith('planner', 'medium')
  const plannerRange = plannerThinking?.querySelector<HTMLInputElement>('input[type="range"]')
  expect(plannerRange).not.toBeNull()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(plannerRange, '4')
    plannerRange?.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(chooseThinking).toHaveBeenCalledWith('planner', 'xhigh')
  await click('[data-testid="fusion-done"]')
  expect(document.querySelector('#fusion-models')).toBeNull()
  await click('#model')
  expect(document.querySelector('[data-testid="fusion-session-roles"]')).toBeNull()
  expect(document.querySelector('.model-picker-session')).toBeNull()
  expect(document.querySelector('#model-picker-fusion .fusion-row-pair')?.textContent).toBe('alpha → beta')
  const primary = control('#model-picker-fusion')
  const catalog = control('#model-listbox')
  expect(document.activeElement).toBe(primary)
  expect(catalog.querySelector('[aria-selected="true"]')).toBeNull()
  await press(primary, 'ArrowDown')
  expect(document.activeElement).toBe(catalog)
  expect(catalog.getAttribute('aria-activedescendant')).toBe('model-picker-option-0')
  await press(catalog, 'ArrowUp')
  expect(document.activeElement).toBe(primary)
  await press(primary, 'ArrowRight')
  expect(document.querySelector('#model-picker-popover #fusion-models')).not.toBeNull()
  await click('#model-picker-popover .model-picker-back')
  expect(document.activeElement).toBe(primary)
  await click('[data-testid="fusion-configure"]')
  const picker = document.querySelector('[data-testid="fusion-worker"]')
  expect(picker?.textContent).toContain('Auto → beta')
  expect(document.querySelector('[data-testid="fusion-planner"]')?.textContent).toContain(
    'Auto → alpha · first',
  )
  await act(async () =>
    picker?.querySelector('input')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })),
  )
  const options = [...document.querySelectorAll<HTMLElement>('.ant-select-item-option')]
  expect(options.map((option) => option.textContent)).toEqual(['Auto → beta', 'beta'])
  expect(options[1]?.title).toBe('second/beta')
  expect(document.querySelector('.fusion-selection-route')?.textContent).toBe('second/beta')
  await act(async () => options[1]?.click())
  expect(choose).toHaveBeenCalledWith('worker', 'second/beta')
  await act(async () =>
    paint({
      ...draft,
      active: true,
      pair: { planner, worker, mode: { planner: 'manual', worker: 'manual' } },
    }),
  )
  expect(picker?.textContent).not.toContain('Auto')
  for (const role of ['planner', 'worker']) {
    const input = document.querySelector(`[data-testid="fusion-${role}"] input`)
    await act(async () => input?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    const auto = [...document.querySelectorAll<HTMLElement>('.ant-select-item-option')].find(
      (option) => option.textContent === 'Auto' && !option.closest('.ant-select-dropdown-hidden'),
    )
    await act(async () => auto?.click())
    expect(choose).toHaveBeenLastCalledWith(role, 'auto')
  }
  await click('[data-testid="fusion-leave"]')
  expect(active).toBe(false)
  expect(document.querySelector('#model-listbox')?.closest('[hidden]')).toBeNull()
  expect(document.activeElement).not.toBe(document.body)
  expect(document.querySelector('#model-picker-popover')?.contains(document.activeElement)).toBe(true)
  await click('[data-testid="fusion-toggle"]')
  expect(active).toBe(true)
  await click('#model-picker-popover .model-picker-back')
  await click('#model-picker-option-0')
  expect(select).toHaveBeenCalledWith(choices[0])
  expect(document.querySelector('#model')?.textContent).not.toContain('Fusion')
  // Search the shared catalog without treating the mode as a model or reporting an empty match.
  const many = Array.from({ length: 8 }, (_, i) => ({ route: 'extra', id: `extra-${i}`, label: 'More' }))
  await act(async () => paint(draft, [...choices, ...many]))
  await click('#model')
  const search = control<HTMLInputElement>('#model-picker-popover [role="combobox"]')
  const filter = async (query: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, query)
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  await filter('beta')
  expect(document.querySelector('#model-picker-fusion')).toBeNull()
  expect(document.querySelector('#model-listbox .model-picker-group-title')?.textContent).toBe('Model 0')
  await filter('fusion')
  expect(document.querySelector('.model-picker-empty')).toBeNull()
  await press(search, 'Enter')
  expect(document.querySelector('#model-picker-popover #fusion-models')).not.toBeNull()
  await click('[data-testid="fusion-leave"]')
  await click('#model')
  // Fewer than 2 distinct models greys out Fusion instead of hiding it, while preserving account headings and list keys.
  await act(async () =>
    paint({
      kind: 'draft',
      active: false,
      loading: false,
      insufficientModels: true,
      choices: {},
      models: [planner],
      choose,
      toggle: vi.fn(),
      retry: vi.fn(),
    }),
  )
  await click('#model')
  expect(document.querySelector('.fusion-row')?.getAttribute('data-disabled')).toBe('true')
  expect(document.querySelector('.fusion-row-pair')?.textContent).toBe('Requires at least 2 distinct models')
  expect(document.querySelector<HTMLButtonElement>('[data-testid="fusion-toggle"]')?.disabled).toBe(true)
  expect(document.querySelector<HTMLButtonElement>('[data-testid="fusion-configure"]')?.disabled).toBe(true)
  expect(document.querySelectorAll('#model-listbox .model-picker-group-title')).toHaveLength(2)
  const list = control('#model-listbox')
  list.focus()
  await press(list, 'ArrowUp')
  expect(list.getAttribute('aria-activedescendant')).toBe('model-picker-option-1')
  await click('#model')
  await act(async () =>
    paint({
      kind: 'locked',
      loading: false,
      pair: { planner: planner.selector, worker: worker.selector },
    }),
  )
  const locked = document.querySelector('[data-testid="fusion-locked"]')
  expect(locked?.querySelector('[data-model-label]')?.textContent).toBe('Fusion')
  expect(locked?.querySelector('[data-model-level]')?.textContent).toBe('alpha → beta')
  expect(locked?.getAttribute('aria-label')).toContain('Planner: first/alpha · Worker: second/beta')
  await click('[data-testid="fusion-locked"]')
  const details = document.querySelector('[data-testid="fusion-locked-details"]')
  expect(details?.textContent).toContain('first/alpha')
  expect(details?.textContent).toContain('second/beta')
  expect(details?.querySelector('button, input')).toBeNull()
  expect(document.querySelector('#model-listbox')).toBeNull()
})

it('awaits async live toggle before expanding configuration and exits live Fusion via onModelSelect directly', async ({
  onTestFinished,
}) => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ sessions: [], channels: [] }))
  const select = vi.fn(async () => true)
  const runtime = await mountRenderedIndex({ composer: { onModelSelect: select } })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(async () => {
    try {
      await act(async () => {
        await runtime.dispose()
      })
    } finally {
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
      localStorage.clear()
      resetWebDom()
    }
  })
  const planner = {
    route: 'first',
    model: 'alpha',
    selector: 'first/alpha',
    canonicalId: 'alpha',
    defaultThinking: 'high' as const,
    supportedThinking: ['low', 'medium', 'high'] as const,
  }
  const worker = {
    route: 'second',
    model: 'beta',
    selector: 'second/beta',
    canonicalId: 'beta',
    defaultThinking: null,
    supportedThinking: [] as const,
  }
  const choices = [
    { route: 'second', id: 'beta', label: 'Model 0' },
    { route: 'first', id: 'alpha', label: 'Model 1' },
  ]
  const paint = (fusion: FusionView) => {
    const model = {
      accessibleName: 'Current model',
      label: 'alpha',
      selected: { route: 'first', id: 'alpha' },
      disabled: false,
      pending: false,
      options: choices,
      fusion,
    }
    runtime.composer?.render({
      cancel: { disabled: true, hidden: true, label: 'Stop' },
      connected: true,
      configured: true,
      hasSession: true,
      hint: { kind: 'shortcut', text: '' },
      input: { disabled: false, placeholder: 'Ask' },
      loading: false,
      model,
      permission: { disabled: false, pending: false, selected: 'workspace' },
      sending: false,
      send: { disabled: false, label: 'Send', mode: 'idle', title: 'Send' },
      stopping: false,
      usage: undefined,
      workspace: { disabled: false, label: 'agnes', title: '/workspace/agnes' },
    })
  }
  const toggle = vi.fn<() => Promise<boolean>>()
  const base: Extract<FusionView, { kind: 'draft' }> = {
    kind: 'draft',
    live: true,
    active: false,
    loading: false,
    choices: {},
    models: [planner, worker],
    pair: { planner, worker, mode: { planner: 'auto', worker: 'auto' } },
    choose: vi.fn(async () => true),
    chooseThinking: vi.fn(async () => true),
    toggle,
    retry: vi.fn(),
  }
  const click = (selector: string) => act(async () => control(selector).click())

  // Failed live toggle does NOT auto-expand the Planner/Worker subpanel.
  toggle.mockResolvedValueOnce(false)
  await act(async () => paint(base))
  await click('#model')
  await click('[data-testid="fusion-toggle"]')
  expect(toggle).toHaveBeenCalledTimes(1)
  expect(document.querySelector('#fusion-models')).toBeNull()

  // Successful live toggle auto-expands the Planner/Worker subpanel.
  toggle.mockImplementationOnce(async () => {
    paint({ ...base, active: true })
    return true
  })
  await click('[data-testid="fusion-toggle"]')
  await vi.waitFor(() => expect(document.querySelector('#fusion-models')).not.toBeNull())

  // Navigating back and clicking a single model in live Fusion calls onModelSelect directly without toggling first.
  toggle.mockClear()
  await click('#model-picker-popover .model-picker-back')
  await click('#model-picker-option-0')
  await vi.waitFor(() => expect(select).toHaveBeenCalledWith(choices[0]))
  expect(toggle).not.toHaveBeenCalled()

  // Unavailable Fusion row puts single-source disabledReason on #model-picker-fusion without native .fusion-row title.
  const { pair: _pair, ...withoutPair } = base
  await act(async () => paint({ ...withoutPair, active: false, insufficientModels: true }))
  await click('#model')
  expect(document.querySelector('.fusion-row')?.hasAttribute('title')).toBe(false)
  expect(document.querySelector('#model-picker-fusion')?.hasAttribute('title')).toBe(false)
  expect(document.querySelector('.fusion-row .agh-tooltip-anchor')?.getAttribute('aria-label')).toContain(
    '2 distinct models',
  )
  expect(document.querySelector('.fusion-row > .agh-tooltip-anchor > #model-picker-fusion')).not.toBeNull()

  // Error view "Use a single model" when !view.active (entered via fusion-configure) navigates back without calling toggle().
  toggle.mockClear()
  await act(async () => paint(base))
  await click('[data-testid="fusion-configure"]')
  expect(document.querySelector('#fusion-models')).not.toBeNull()
  await act(async () => paint({ ...withoutPair, active: false }))
  const statusButtons = document.querySelectorAll<HTMLButtonElement>('#fusion-models .fusion-status button')
  expect(statusButtons.length).toBe(2)
  await act(async () => statusButtons[1]?.click())
  expect(document.querySelector('#fusion-models')).toBeNull()
  expect(toggle).not.toHaveBeenCalled()
})
