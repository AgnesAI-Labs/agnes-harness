/** @vitest-environment happy-dom */
import type { ConfigModel } from '@agnes/protocol'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ModelEditor, modelEditorError } from '../src/settings/model-editor.js'

let root: Root | undefined
const base: ConfigModel = { id: 'Org/model:v1', name: 'Org/model:v1' }
function editor(initial: ConfigModel, props: Partial<ComponentProps<typeof ModelEditor>> = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  document.body.append(host)
  const mounted = createRoot(host)
  root = mounted
  let current = initial
  const render = (model: ConfigModel) => {
    current = model
    mounted.render(<ModelEditor model={model} onChange={render} {...props} />)
  }
  act(() => render(initial))
  return () => current
}

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.replaceChildren()
  document.documentElement.lang = ''
  vi.unstubAllGlobals()
})

function element<T extends HTMLElement>(selector: string) {
  const control = document.querySelector<T>(selector)
  if (!control) throw new Error(`Missing control ${selector}`)
  return control
}
function field(label: string) {
  return element<HTMLInputElement>(`input[aria-label="${label}"]`)
}
function type(label: string, value: string) {
  const input = field(label)
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
function select(value: string) {
  const menu = element<HTMLSelectElement>('select')
  act(() => {
    menu.value = value
    menu.dispatchEvent(new Event('change', { bubbles: true }))
  })
}
function click(selector: string) {
  act(() => element(selector).click())
}

describe('inline model editor', () => {
  it('keeps an added ID editable, follows the ID until named, and omits cleared limits', () => {
    const draft = editor({ id: '', name: '' }, { adding: true })
    type('Model ID', base.id)
    expect(draft()).toEqual(base)
    expect(field('Display name').value).toBe('')
    type('Display name', 'Local')
    type('Model ID', 'New-ID')
    expect(draft()).toEqual({ id: 'New-ID', name: 'Local' })
    type('Display name', '')
    type('Context window', '8192')
    type('Max output tokens', '8193')
    expect(modelEditorError(draft())).toBeTruthy()
    type('Max output tokens', '')
    expect(draft()).toEqual({ id: 'New-ID', name: 'New-ID', contextWindow: 8192, limitsUserOverride: true })
    expect(modelEditorError(draft())).toBeUndefined()
    type('Context window', '')
    expect(draft()).toEqual({ id: 'New-ID', name: 'New-ID' })
  })

  it.each([
    [
      'the automatic output follows an edited window',
      { contextWindow: 128_000, maxTokens: 8_192 },
      ['Context window', '1000000'],
      { contextWindow: 1_000_000 },
    ],
    [
      'the automatic window follows an edited output',
      { contextWindow: 128_000, maxTokens: 8_192 },
      ['Max output tokens', '20000'],
      { maxTokens: 20_000 },
    ],
    [
      'an earlier version marked the automatic pair',
      { contextWindow: 128_000, maxTokens: 8_192, limitsUserOverride: true as const },
      ['Context window', '1000000'],
      { contextWindow: 1_000_000 },
    ],
    [
      'a reported output stays',
      { contextWindow: 262_144, maxTokens: 65_536 },
      ['Context window', '200000'],
      { contextWindow: 200_000, maxTokens: 65_536 },
    ],
    [
      'an output typed before stays',
      { contextWindow: 262_144, maxTokens: 8_192, limitsUserOverride: true as const },
      ['Context window', '1000000'],
      { contextWindow: 1_000_000, maxTokens: 8_192 },
    ],
  ])('marks only the edited limit as a choice: %s', (_label, limits, [label, value], expected) => {
    const draft = editor({ ...base, ...limits }, { automaticLimits: true })
    type(label as string, value as string)
    expect(draft()).toEqual({ ...base, ...expected, limitsUserOverride: true })
  })

  it('leaves a catalogue model that happens to have these limits alone', () => {
    const draft = editor({ ...base, contextWindow: 128_000, maxTokens: 8_192 })
    type('Context window', '64000')
    expect(draft()).toMatchObject({ contextWindow: 64_000, maxTokens: 8_192 })
  })

  it('leaves inherited reasoning intact and preserves a hidden legacy budget across default changes', () => {
    const inherited = {
      ...base,
      reasoning: true,
      thinkingLevelMap: { low: 'lite', high: 'full' },
      defaultSettings: { contextWindow: 4096 },
    }
    const draft = editor(inherited)
    expect(field('Model ID').readOnly).toBe(true)
    expect(field('Model ID').title).toBe(base.id)
    expect(document.querySelector('input[value="4096"]')).toBeNull()
    expect(document.querySelector('button[aria-expanded="false"][aria-controls]')).toBeTruthy()
    expect(document.querySelector('[role=combobox]')?.getAttribute('aria-label')).toContain(
      'Default reasoning effort',
    )
    select('high')
    expect(draft()).toEqual({ ...inherited, defaultSettings: { thinking: 'high', contextWindow: 4096 } })
    select('')
    expect(draft()).toEqual(inherited)
    select('low')
    click('button[aria-controls]:not([role=combobox])')
    type('API parameter value 2', 'deep')
    expect(draft().thinkingEfforts).toEqual({ low: 'lite', high: 'deep' })
    click('[aria-label="Remove mapping Low"]')
    expect(draft().defaultSettings).toEqual({ contextWindow: 4096 })
    select('high')
    click('[role=switch]')
    expect(draft().thinkingEfforts).toBe(false)
    expect(draft().defaultSettings).toEqual({ contextWindow: 4096 })
    click('[role=switch]')
    expect(draft().thinkingEfforts).toEqual({ high: 'deep' })
    expect(inherited.thinkingLevelMap.high).toBe('full')
  })

  it('honors explicit overrides, validates incomplete mappings and limits choices to unused levels', () => {
    const draft = editor({
      ...base,
      reasoning: false,
      thinkingEfforts: { medium: 'normal' },
      thinkingLevelMap: { high: 'slow' },
    })
    click('button[aria-controls]:not([role=combobox])')
    expect(field('API parameter value 1').value).toBe('normal')
    const add = Array.from(document.querySelectorAll('button')).find((node) =>
      node.textContent?.includes('Add mapping'),
    )
    if (!add) throw new Error('Missing Add mapping')
    act(() => add.click())
    expect(modelEditorError(draft())).toBeTruthy()
    type('API parameter value 2', 'none')
    expect(draft().thinkingEfforts).toEqual({ medium: 'normal', off: 'none' })
    expect(modelEditorError(draft())).toBeUndefined()
    expect(document.querySelectorAll('select')[2]?.querySelector('[value=medium]')).toBeNull()
  })

  it('separates input overrides from generation protocols and removes explicit hints on auto', () => {
    const draft = editor({ ...base, mediaCapabilities: ['image'], mediaWire: 'chat-modalities' })
    expect(document.querySelector('select')?.value).toBe('chat-modalities')
    expect(document.querySelector<HTMLInputElement>('input[value=text]')?.disabled).toBe(true)
    click('input[value=image]')
    expect(draft()).toMatchObject({
      input: ['text', 'image'],
      inputUserOverride: true,
      mediaWire: 'chat-modalities',
    })
    select('')
    expect(draft()).not.toHaveProperty('mediaWire')
    select('chat-modalities')
    expect(draft().mediaWire).toBe('chat-modalities')
    click('input[value=video]')
    expect(draft()).not.toHaveProperty('mediaWire')
    expect(Array.from(document.querySelectorAll('option'), (o) => o.value)).toEqual([''])
    click('input[value=image][aria-label="Image generation"]')
    expect(Array.from(document.querySelectorAll('option'), (o) => o.value)).toEqual(['', 'openai-videos'])
    select('openai-videos')
    expect(draft()).toMatchObject({
      mediaCapabilities: ['video'],
      mediaWire: 'openai-videos',
      input: ['text', 'image'],
    })
  })

  it('keeps catalogue declarations locked while allowing a default preference', () => {
    const initial = { ...base, reasoning: true, thinkingLevelMap: { high: 'full' } }
    const draft = editor(initial, { catalogueReadOnly: true })
    expect(field('Display name').disabled).toBe(true)
    expect(field('Context window').disabled).toBe(true)
    expect(element<HTMLButtonElement>('[role=switch]').disabled).toBe(true)
    select('high')
    expect(draft()).toEqual({ ...initial, defaultSettings: { thinking: 'high' } })
  })

  it('localizes disabled fields and does not emit an override on render', () => {
    document.documentElement.lang = 'zh-CN'
    const onChange = vi.fn()
    editor({ ...base, reasoning: true, thinkingEfforts: false }, { disabled: true, onChange })
    expect(field('模型 ID').disabled).toBe(true)
    expect(document.querySelector('select')).toBeNull()
    expect(document.querySelector('input:enabled')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('accepts legacy implicit reasoning and rejects malformed drafts', () => {
    expect(
      modelEditorError({ ...base, reasoning: true, defaultSettings: { thinking: 'high' } }),
    ).toBeUndefined()
    for (const patch of [
      { id: '' },
      { id: 'bad id' },
      { id: 'x'.repeat(257) },
      { contextWindow: 0 },
      { maxTokens: 1.5 },
      { thinkingEfforts: {} },
      { thinkingEfforts: { other: 'value' } },
      { thinkingEfforts: { high: ' ' } },
      { thinkingEfforts: false, defaultSettings: { thinking: 'high' } },
      { thinkingEfforts: { low: 'lite' }, defaultSettings: { thinking: 'high' } },
      { mediaCapabilities: ['video'], mediaWire: 'chat-modalities' },
    ] satisfies Partial<ConfigModel>[]) {
      expect(modelEditorError({ ...base, ...patch })).toBeTruthy()
    }
  })
})
