/** @vitest-environment happy-dom */
import type { ConfigModel, ConfigTestResult } from '@agnes/protocol'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { AccountModelManager } from '../src/settings/model-manager.js'

type Props = ComponentProps<typeof AccountModelManager>
let root: Root
const originalLang = document.documentElement.lang

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  document.documentElement.lang = originalLang
  vi.unstubAllGlobals()
})

function mount(options: Partial<Props> = {}, lang = 'zh-CN') {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  document.documentElement.lang = lang
  root = createRoot(document.body.appendChild(document.createElement('div')))
  const props: Props = {
    models: [],
    removed: new Map(),
    retained: undefined,
    saved: new Map(),
    defaultId: '',
    allowAdd: true,
    disabled: false,
    discover: async () => ({ verified: true, models: [] }),
    onAddingChange: vi.fn(),
    onChange(next, removed) {
      render({ models: next, removed: removed ?? props.removed })
    },
    ...options,
  }
  function render(patch: Partial<Props>) {
    Object.assign(props, patch)
    root.render(<AccountModelManager {...props} />)
  }
  act(() => render({}))
  return { props, update: (patch: Partial<Props>) => act(() => render(patch)) }
}

function element<T extends HTMLElement = HTMLElement>(selector: string) {
  const node = document.querySelector<T>(selector)
  if (!node) throw new Error(`Missing ${selector}`)
  return node
}
function button(text: string) {
  const node = Array.from(document.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  )
  if (!node) throw new Error(`Missing button ${text}`)
  return node
}
async function click(node: HTMLElement) {
  await act(async () => node.click())
}
function input(selector: string, value: string) {
  const node = element<HTMLInputElement>(selector)
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(node, value)
    node.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const fetchModels = () => click(element('[data-testid="compatible-fetch-models"]'))
const checkbox = (id: string) => element<HTMLInputElement>(`[role="dialog"] input[value="${id}"]`)
const toggle = (id: string) => element(`[data-model-id="${id}"] button[aria-expanded]`)
const model = (id: string) => ({ id, name: id })

it('keeps edits and omitted models across filtered discovery, explicit deselection and deletion', async () => {
  const primary = model('main')
  const edited: ConfigModel = {
    id: 'org/model',
    name: 'Old',
    contextWindow: 128000,
    maxTokens: 16000,
    input: ['image', 'text'],
    inputUserOverride: true,
    mediaCapabilities: ['image'],
    mediaWire: 'chat-modalities',
    thinkingEfforts: { high: 'slow' },
    defaultSettings: { thinking: 'high' },
  }
  const manual = model('manual')
  const other = model('other')
  const extra = model('org/Model')
  const { props, update } = mount({
    models: [primary, edited, manual, other],
    defaultId: 'main',
    discover: async () => ({
      verified: true,
      models: [model('org/model'), primary, other, extra, extra, model('hidden')],
    }),
  })
  expect(toggle('org/model').getAttribute('aria-expanded')).toBe('false')
  expect(element<HTMLButtonElement>('button[aria-label="移除 main"]').disabled).toBe(true)
  await click(toggle('main'))
  await click(toggle('org/model'))
  expect(toggle('main').getAttribute('aria-expanded')).toBe('true')
  input('[data-model-id="org/model"] input[aria-label="显示名称"]', 'Alias')
  const alias = { ...edited, name: 'Alias' }
  await fetchModels()
  expect(checkbox('main').disabled).toBe(true)
  expect(checkbox('org/model').checked).toBe(true)
  expect(checkbox('org/Model').checked).toBe(false)
  input('[role="dialog"] input[type="search"]', 'ORG/')
  await click(button('全选'))
  await click(button('取消全选'))
  await click(checkbox('org/Model'))
  expect(props.models).toEqual([primary, alias, manual, other])
  // A parent refresh can supply a newer draft while the preview is open.
  const latest = { ...primary, reasoning: false, thinkingEfforts: false as const }
  update({ models: [latest, alias, manual, other] })
  await click(button('更新列表'))
  expect(props.models).toEqual([latest, alias, manual, other])
  expect(element('[role="dialog"]').textContent).toContain('Alias')
  expect(element('[role="dialog"]').textContent).toContain('org/model')
  await click(button('取消'))
  expect(checkbox('org/model').checked).toBe(false)
  expect(checkbox('org/Model').checked).toBe(true)
  await click(button('更新列表'))
  await click(button('确认移除'))
  expect(props.models).toEqual([latest, manual, other, extra])
  await fetchModels()
  await click(checkbox('org/model'))
  await click(button('更新列表'))
  expect(props.models).toEqual([latest, manual, other, extra, alias])
  await click(element('button[aria-label="移除 Alias"]'))
  expect(props.models).toEqual([latest, manual, other, extra, alias])
  await click(button('取消'))
  expect(props.models).toEqual([latest, manual, other, extra, alias])
  await click(element('button[aria-label="移除 Alias"]'))
  update({ disabled: true })
  expect(button('确认移除').disabled).toBe(true)
  update({ disabled: false })
  await click(button('确认移除'))
  expect(props.models).toEqual([latest, manual, other, extra])
  await fetchModels()
  await click(checkbox('org/model'))
  await click(button('更新列表'))
  expect(props.models).toEqual([latest, manual, other, extra, alias])
})

it('validates additions, blocks saving only while adding and reveals errors hidden by search', async () => {
  const retained = new Map([['saved', model('saved')]])
  const { props, update } = mount({ models: [model('id')], retained, allowAdd: false })
  expect(document.querySelector('[data-testid="account-add-model"]')).toBeNull()
  update({ allowAdd: true })
  const start = () => click(element('[data-testid="account-add-model"]'))
  await start()
  expect(props.onAddingChange).toHaveBeenLastCalledWith(true)
  const id = 'input[aria-label="模型 ID"]'
  for (const invalid of ['', 'id', 'saved', 'two words', 'x'.repeat(257)]) {
    input(id, invalid)
    expect(button('添加到列表').disabled).toBe(true)
  }
  await click(button('取消添加'))
  expect(props.onAddingChange).toHaveBeenLastCalledWith(false)
  expect(props.models).toEqual([model('id')])
  await start()
  input(id, 'Org/Model:v6')
  await click(button('添加到列表'))
  expect(props.onAddingChange).toHaveBeenLastCalledWith(false)
  expect(props.models).toEqual([model('Org/Model:v6'), model('id')])
  expect(toggle('Org/Model:v6').getAttribute('aria-expanded')).toBe('true')
  await click(toggle('Org/Model:v6'))
  input('input[type="search"]', 'id')
  expect(document.querySelector('[data-model-id="Org/Model:v6"]')).toBeNull()
  update({
    models: [{ ...model('Org/Model:v6'), contextWindow: 2, maxTokens: 3 }, model('id')],
    focusError: { id: 'Org/Model:v6' },
  })
  expect(toggle('Org/Model:v6').getAttribute('aria-expanded')).toBe('true')
  expect(element('[data-model-id="Org/Model:v6"]').contains(document.activeElement)).toBe(true)
  expect(element('[role="alert"]').textContent).toContain('最大输出')
})

it.each([
  [true, { contextWindow: 1_000_000, maxTokens: 128_000 }],
  [false, { contextWindow: 128_000, maxTokens: 8_192 }],
])(
  'a new listing replaces fallback limits only (account declares models: %s)',
  async (allowAdd, expected) => {
    const fallback = { contextWindow: 128_000, maxTokens: 8_192 }
    const typed = {
      ...model('typed'),
      contextWindow: 64_000,
      maxTokens: 16_000,
      limitsUserOverride: true as const,
    }
    const { props } = mount({
      allowAdd,
      models: [{ ...model('main'), ...fallback }, typed],
      defaultId: 'main',
      discover: async () => ({
        verified: true,
        models: ['main', 'typed'].map((id) => ({
          ...model(id),
          contextWindow: 1_000_000,
          maxTokens: 128_000,
        })),
      }),
    })
    await fetchModels()
    expect(props.models[0]).toMatchObject(fallback)
    await click(button('更新列表'))
    expect(props.models).toEqual([{ ...model('main'), ...expected }, typed])
  },
)

const typedPair = { contextWindow: 128_000, maxTokens: 8_192, limitsUserOverride: true as const }
it.each<
  [string, Partial<ConfigModel> | undefined, Partial<ConfigModel>, Partial<ConfigModel>, Partial<ConfigModel>]
>([
  [
    'keeps a pair typed in this draft that equals the defaults',
    { contextWindow: 1_000_000, maxTokens: 256_000 },
    typedPair,
    { contextWindow: 1_000_000, maxTokens: 256_000 },
    typedPair,
  ],
  [
    'keeps that pair on a model added by hand',
    undefined,
    typedPair,
    { contextWindow: 1_000_000, maxTokens: 128_000 },
    typedPair,
  ],
  [
    'replaces the pair that an earlier version marked',
    typedPair,
    typedPair,
    { contextWindow: 1_000_000, maxTokens: 128_000 },
    { contextWindow: 1_000_000, maxTokens: 128_000 },
  ],
  [
    'lowers an untouched window',
    { contextWindow: 262_144, maxTokens: 8_192 },
    { contextWindow: 262_144, maxTokens: 8_192 },
    { contextWindow: 32_768, maxTokens: 8_192 },
    { contextWindow: 32_768, maxTokens: 8_192 },
  ],
  [
    'lowers both limits when the output no longer fits',
    { contextWindow: 262_144, maxTokens: 65_536, limitsUserOverride: true },
    { contextWindow: 262_144, maxTokens: 65_536, limitsUserOverride: true },
    { contextWindow: 32_768, maxTokens: 32_768 },
    { contextWindow: 32_768, maxTokens: 32_768, limitsUserOverride: true },
  ],
  [
    'does not undo an unsaved edit with the saved value',
    { contextWindow: 131_072, maxTokens: 20_000 },
    { contextWindow: 262_144, maxTokens: 20_000, limitsUserOverride: true },
    { contextWindow: 131_072, maxTokens: 20_000 },
    { contextWindow: 262_144, maxTokens: 20_000, limitsUserOverride: true },
  ],
  [
    'fills an automatic output with the reported one',
    { contextWindow: 262_144, limitsUserOverride: true },
    { contextWindow: 262_144, limitsUserOverride: true },
    { contextWindow: 262_144, maxTokens: 65_536 },
    { contextWindow: 262_144, maxTokens: 65_536, limitsUserOverride: true },
  ],
  [
    'leaves an automatic output automatic when nothing was reported',
    undefined,
    { contextWindow: 262_144, limitsUserOverride: true },
    { contextWindow: 128_000, maxTokens: 8_192 },
    { contextWindow: 262_144, limitsUserOverride: true },
  ],
])('updating the list %s', async (_label, saved, draft, listed, expected) => {
  const { props } = mount({
    models: [{ ...model('main'), ...draft }],
    saved: new Map(saved ? [['main', { ...model('main'), ...saved }]] : []),
    defaultId: 'main',
    discover: async () => ({ verified: true, models: [{ ...model('main'), ...listed }] }),
  })
  await fetchModels()
  await click(button('更新列表'))
  expect(props.models).toEqual([{ ...model('main'), ...expected }])
})

it('ignores retired previews, handles failures and never selects or applies candidates implicitly', async () => {
  let complete: (result: ConfigTestResult) => void = () => {}
  const slow = new Promise<ConfigTestResult>((resolve) => {
    complete = resolve
  })
  const discover = vi
    .fn<Props['discover']>()
    .mockReturnValueOnce(slow)
    .mockResolvedValueOnce({ verified: false, models: [], catalogueError: { reason: 'timeout' } })
    .mockRejectedValueOnce(new Error('private transport details'))
    .mockResolvedValue({ verified: true, models: [model('fresh')] })
  const { props, update } = mount({ discover, onChange: vi.fn() }, 'en')
  await fetchModels()
  await click(button('Cancel'))
  await fetchModels()
  await act(async () => complete({ verified: true, models: [model('stale')] }))
  expect(element('[role="alert"]').textContent).toContain('time')
  await click(button('Retry'))
  expect(element('[role="alert"]').textContent).not.toContain('private')
  await click(button('Retry'))
  expect(checkbox('fresh').checked).toBe(false)
  await click(checkbox('fresh'))
  await click(button('Cancel'))
  await fetchModels()
  expect(checkbox('fresh').checked).toBe(false)
  await click(button('Update list'))
  expect(props.onChange).not.toHaveBeenCalled()
  update({ disabled: true })
  expect(element<HTMLButtonElement>('[data-testid="compatible-fetch-models"]').disabled).toBe(true)
  expect(element<HTMLButtonElement>('[data-testid="account-add-model"]').disabled).toBe(true)
})
