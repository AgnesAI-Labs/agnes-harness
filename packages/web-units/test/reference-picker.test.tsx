/** @vitest-environment happy-dom */
import { SettingsTextArea } from '@agnes/web-ui'
import { act, createElement, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { composerLocaleCatalog } from '../src/locales/composer.js'
import { createComposerReferences, ReferencePicker } from '../src/reference-picker.js'

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.useRealTimers()
})

it('navigates a combobox, selects locators without submitting', async () => {
  const candidates = [
    { source: 'file', id: 'first.txt', label: 'First' },
    { source: 'session', id: 'previous', label: 'Previous' },
  ]
  let pauseSearch = false
  let releaseSearch: (() => void) | undefined
  const adapter = createComposerReferences(async () => {
    if (pauseSearch)
      await new Promise<void>((resolve) => {
        releaseSearch = resolve
      })
    return { items: candidates, truncated: false }
  })
  const textarea = createRef<HTMLTextAreaElement>()
  const submit = vi.fn()
  const t = (key: string) => composerLocaleCatalog.en[key] ?? key
  // The draft belongs to the composer; this fixture owner applies the requested replacement.
  const edit = vi.fn((start: number, end: number, text: string) =>
    textarea.current?.setRangeText(text, start, end, 'end'),
  )
  const render = (disabled: boolean) =>
    root.render(
      createElement(
        'form',
        { onSubmit: submit },
        createElement(ReferencePicker, { textarea, edit, adapter, t, disabled }),
        createElement(SettingsTextArea, { ref: textarea, disabled }),
      ),
    )
  await act(async () => render(false))
  const input = textarea.current
  if (!input) throw new Error('Missing textarea')
  const query = async (value: string) => {
    await act(async () => {
      input.value = value
      input.setSelectionRange(value.length, value.length)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120)
    })
  }
  const key = async (name: string) => {
    const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })
    await act(async () => {
      input.dispatchEvent(event)
    })
    return event
  }
  await query('@')
  expect(input.getAttribute('role')).toBe('combobox')
  expect(input.getAttribute('aria-expanded')).toBe('true')
  expect(document.getElementById(input.getAttribute('aria-controls') ?? '')?.getAttribute('role')).toBe(
    'listbox',
  )
  expect(host.querySelector('.reference-popup')?.getAttribute('data-layout')).toBe('overview')
  expect(host.querySelectorAll('[data-testid="reference-option"]')).toHaveLength(2)
  await act(async () => {
    host.querySelector<HTMLInputElement>('.reference-layout-switch input[value="tabs"]')?.click()
  })
  expect(host.querySelector('.reference-popup')?.getAttribute('data-layout')).toBe('tabs')
  expect(host.querySelectorAll('[data-testid="reference-option"]')).toHaveLength(1)
  await act(async () => {
    host.querySelector<HTMLInputElement>('.reference-source-tabs input[value="session"]')?.click()
  })
  expect(host.querySelector('[data-testid="reference-option"]')?.textContent).toContain('Previous')
  await act(async () => {
    host.querySelector<HTMLInputElement>('.reference-layout-switch input[value="sources"]')?.click()
  })
  expect(host.querySelectorAll('.reference-source-choice')).toHaveLength(3)
  await key('ArrowDown')
  await key('Enter')
  expect(host.querySelector('[data-testid="reference-option"]')?.textContent).toContain('Previous')
  await act(async () => {
    host.querySelector<HTMLInputElement>('.reference-layout-switch input[value="overview"]')?.click()
  })
  await key('ArrowDown')
  expect(host.querySelector('[aria-selected="true"]')?.textContent).toContain('Previous')
  expect((await key('Enter')).defaultPrevented).toBe(true)
  expect(adapter.getSnapshot()).toEqual([candidates[1]])
  const selectedSession = host.querySelector<HTMLElement>('[data-testid="reference-draft-chips"] li')
  expect(selectedSession?.getAttribute('data-source')).toBe('session')
  expect(selectedSession?.textContent).toContain('Previous')
  expect(selectedSession?.textContent).not.toContain('@session')
  expect(selectedSession?.querySelector('svg')).toBeTruthy()
  // The consumed `@query` is handed back to the owner as one edit.
  expect(edit).toHaveBeenLastCalledWith(0, 1, '')
  expect(input.value).toBe('')
  expect(submit).not.toHaveBeenCalled()
  pauseSearch = true
  await query('@file')
  // Lazy session admission temporarily disables and blurs the composer during this search.
  await act(async () => render(true))
  expect(host.querySelectorAll('[data-testid="reference-option"]')).toHaveLength(0)
  await act(async () => input.dispatchEvent(new FocusEvent('blur')))
  await act(async () => render(false))
  await act(async () => releaseSearch?.())
  expect(input.getAttribute('role')).toBe('combobox')
  expect(host.querySelectorAll('[data-testid="reference-option"]')).toHaveLength(2)
  await key('Escape')
  expect(input.hasAttribute('aria-controls')).toBe(false)
  await act(async () => adapter.remove('session', 'previous'))
  expect(host.querySelector('[data-testid="reference-draft-chips"]')).toBeNull()
})

it('bounds and deduplicates draft references and refuses stale search results after a scope change', async () => {
  let resolve!: (value: { items: []; truncated: false }) => void
  let entered!: () => void
  const started = new Promise<void>((done) => {
    entered = done
  })
  const adapter = createComposerReferences(
    () =>
      new Promise((done) => {
        resolve = done
        entered()
      }),
  )
  for (let id = 0; id < 8; id++)
    expect(adapter.select({ source: 'file', id: String(id), label: String(id) })).toBe(true)
  expect(adapter.select({ source: 'file', id: 'overflow', label: 'Overflow' })).toBe(false)
  const pending = adapter.search('file')
  const rejected = expect(pending).rejects.toThrow('scope changed')
  await started
  adapter.clear()
  resolve({ items: [], truncated: false })
  await rejected
  adapter.restore([
    { source: 'file', id: 'same', label: 'Same' },
    { source: 'file', id: 'same', label: 'Same' },
  ])
  expect(adapter.getSnapshot()).toHaveLength(1)
})

it('previews bounded groups and expands the current results without another search', async () => {
  const search = vi.fn(async () => ({
    items: [
      ...['a', 'b', 'c', 'd'].map((id) => ({ source: 'file', id, label: id })),
      ...['one', 'two', 'three'].map((id) => ({ source: 'session', id, label: id })),
      { source: 'kb', id: 'article', label: 'Article' },
    ],
    truncated: false,
  }))
  const textarea = createRef<HTMLTextAreaElement>()
  await act(async () =>
    root.render(
      createElement(
        'div',
        null,
        createElement(ReferencePicker, {
          textarea,
          edit: vi.fn(),
          adapter: createComposerReferences(search),
          t: (key: string) => composerLocaleCatalog.en[key] ?? key,
          disabled: false,
        }),
        createElement(SettingsTextArea, { ref: textarea }),
      ),
    ),
  )
  const input = textarea.current
  if (!input) throw new Error('Missing textarea')
  await act(async () => {
    input.value = '@'
    input.setSelectionRange(1, 1)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await vi.advanceTimersByTimeAsync(120)
  })
  expect(host.querySelectorAll('[data-testid="reference-option"]')).toHaveLength(6)
  await act(async () => {
    host.querySelector<HTMLButtonElement>('.reference-group-heading button')?.click()
  })
  expect(host.querySelectorAll('[data-testid="reference-option"]')).toHaveLength(7)
  await act(async () => {
    host.querySelector<HTMLInputElement>('.reference-layout-switch input[value="tabs"]')?.click()
  })
  await act(async () => {
    host.querySelector<HTMLInputElement>('.reference-source-tabs input[value="all"]')?.click()
  })
  expect(host.querySelectorAll('[data-testid="reference-option"]')).toHaveLength(5)
  await act(async () => {
    host.querySelector<HTMLButtonElement>('.reference-group-heading button')?.click()
  })
  expect(host.querySelectorAll('[data-testid="reference-option"]')).toHaveLength(8)
  expect(search).toHaveBeenCalledTimes(1)
})

it('starts the latest search without waiting for an older request to settle', async () => {
  let releaseFirst!: (value: { items: []; truncated: false }) => void
  const signals: AbortSignal[] = []
  const queries: string[] = []
  const adapter = createComposerReferences((query, signal) => {
    queries.push(query)
    signals.push(signal)
    return query === 'old'
      ? new Promise((resolve) => {
          releaseFirst = resolve
        })
      : Promise.resolve({ items: [], truncated: false })
  })
  const old = adapter.search('old')
  const oldRejected = expect(old).rejects.toThrow('scope changed')
  await vi.waitFor(() => expect(queries).toEqual(['old']))
  await expect(adapter.search('new')).resolves.toEqual({ items: [], truncated: false })
  expect(queries).toEqual(['old', 'new'])
  expect(signals[0]?.aborted).toBe(true)
  releaseFirst({ items: [], truncated: false })
  await oldRejected
})

it('enters a folder, returns to its parent, and selects its location with Tab', async () => {
  const search = vi.fn(async (query: string) => ({
    items:
      query === ''
        ? [{ source: 'folder', id: 'src', label: 'src' }]
        : query === 'packages/'
          ? [{ source: 'folder', id: 'packages/@scope', label: 'packages/@scope' }]
          : [{ source: 'file', id: 'src/main.ts', label: 'src/main.ts' }],
    truncated: false,
  }))
  const adapter = createComposerReferences(search)
  const textarea = createRef<HTMLTextAreaElement>()
  const chooseFile = vi.fn(() => true)
  const edit = (start: number, end: number, value: string) =>
    textarea.current?.setRangeText(value, start, end, 'end')
  const t = (key: string) => composerLocaleCatalog.en[key] ?? key
  await act(async () =>
    root.render(
      createElement(
        'div',
        null,
        createElement(ReferencePicker, { textarea, edit, adapter, chooseFile, t, disabled: false }),
        createElement(SettingsTextArea, { ref: textarea }),
      ),
    ),
  )
  const input = textarea.current
  if (!input) throw new Error('Missing textarea')
  const type = async (value: string) => {
    await act(async () => {
      input.value = value
      input.setSelectionRange(value.length, value.length)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await vi.advanceTimersByTimeAsync(120)
    })
  }
  const key = async (name: string) => {
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
      await vi.advanceTimersByTimeAsync(120)
    })
  }
  await type('@')
  await key('Enter')
  expect(input.value).toBe('@src/')
  await key('Backspace')
  expect(input.value).toBe('@')
  await key('Tab')
  expect(chooseFile).toHaveBeenCalledWith('src', true, { start: 0, end: 1, query: '' })
  await type('@packages/')
  await key('Enter')
  expect(input.value).toBe('@"packages/@scope/')
  expect(search).toHaveBeenCalledWith('"packages/@scope/', expect.any(AbortSignal))
})
