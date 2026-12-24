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

async function mountPicker(adapter: ReturnType<typeof createComposerReferences>) {
  const textarea = createRef<HTMLTextAreaElement>()
  await act(async () => {
    root.render(
      createElement(
        'div',
        null,
        createElement(ReferencePicker, {
          adapter,
          textarea,
          edit: (start, end, text) => textarea.current?.setRangeText(text, start, end, 'end'),
          t: (key) => composerLocaleCatalog.en[key] ?? key,
          disabled: false,
        }),
        createElement(SettingsTextArea, { ref: textarea }),
      ),
    )
  })
  const input = textarea.current
  if (!input) throw new Error('Missing textarea')
  return input
}

const filePage = (id: string) => ({ items: [{ source: 'file', id, label: id }], truncated: false })
const option = () => host.querySelector<HTMLElement>('[data-testid="reference-option"]')
const status = () => host.querySelector('[data-testid="reference-status"]')?.textContent
const tick = (ms = 120) => act(async () => vi.advanceTimersByTimeAsync(ms))
const changeInput = (input: HTMLTextAreaElement, value: string, caret = value.length, inputType?: string) => {
  input.value = value
  input.setSelectionRange(caret, caret)
  input.dispatchEvent(
    inputType ? new InputEvent('input', { bubbles: true, inputType }) : new Event('input', { bubbles: true }),
  )
}
const press = (input: HTMLTextAreaElement, key: string, options?: KeyboardEventInit) =>
  input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }))
const clickOption = (item: HTMLElement | null) =>
  item?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))

it.each(['success', 'failure'])('cancels before the next debounce and ignores late %s', async (late) => {
  let finishOld!: () => void
  const search = vi.fn((query: string, _signal: AbortSignal) =>
    query === 'old'
      ? new Promise<ReturnType<typeof filePage>>((resolve, reject) => {
          finishOld = () =>
            late === 'success' ? resolve(filePage('old.txt')) : reject(new Error('Old search failed'))
        })
      : Promise.resolve(filePage('new.txt')),
  )
  const adapter = createComposerReferences(search)
  const input = await mountPicker(adapter)
  await act(async () => changeInput(input, '@old'))
  await tick()
  const signal = search.mock.calls[0]?.[1]
  expect(signal?.aborted).toBe(false)
  await act(async () => {
    changeInput(input, '@new')
    expect(signal?.aborted).toBe(true)
  })
  await tick(119)
  expect(search.mock.calls.map(([query]) => query)).toEqual(['old'])
  if (late === 'success') await act(async () => finishOld())
  expect(status()).toBe(composerLocaleCatalog.en['composer.reference.loading'])
  expect(option()).toBeNull()
  await tick(1)
  if (late === 'failure') await act(async () => finishOld())
  expect(option()?.textContent).toContain('new.txt')
  expect(status()).toBe(composerLocaleCatalog.en['composer.reference.keyboard'])
  await act(async () => {
    expect(press(input, 'Enter')).toBe(false)
  })
  expect(adapter.getSnapshot()).toEqual(filePage('new.txt').items)
})

it.each(['Enter', 'Tab', 'mouse'])('rejects stale options during a fast %s selection', async (action) => {
  const adapter = createComposerReferences(async (query) => filePage(`${query}.txt`))
  const input = await mountPicker(adapter)
  const choose = () => (action === 'mouse' ? clickOption(option()) : press(input, action))
  await act(async () => changeInput(input, '@old'))
  await tick()
  expect(option()?.textContent).toContain('old.txt')
  await act(async () => {
    changeInput(input, '@new') // The old option is still mounted until React commits.
    choose()
    expect(input.value).toBe('@new')
    expect(adapter.getSnapshot()).toEqual([])
  })
  // Tab with no current option leaves the popup, just as it does while loading.
  if (action === 'Tab') await act(async () => changeInput(input, '@new'))
  await tick()
  expect(option()?.textContent).toContain('new.txt')
  await act(async () => {
    choose()
  })
  expect(adapter.getSnapshot()).toEqual(filePage('new.txt').items)
})

it('checks the @ position before selecting even when the query text matches', async () => {
  const adapter = createComposerReferences(async () => filePage('same.txt'))
  const input = await mountPicker(adapter)
  await act(async () => changeInput(input, '@same @same', 5))
  await tick()
  await act(async () => {
    input.setSelectionRange(11, 11)
    clickOption(option()) // The native caret moved before its click or keyup was delivered.
    expect(adapter.getSnapshot()).toEqual([])
    expect(input.value).toBe('@same @same')
    input.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await tick()
  await act(async () => clickOption(option()))
  expect(adapter.getSnapshot()).toEqual(filePage('same.txt').items)
  expect(input.value).toBe('@same ')
})

it('cancels on close and searches afresh on reopen without crossing draft scopes', async () => {
  let finishClosed!: () => void
  const search = vi.fn(async (query: string, _signal: AbortSignal) => {
    if (query === 'closed' && !finishClosed)
      return new Promise<ReturnType<typeof filePage>>((resolve) => {
        finishClosed = () => resolve(filePage('closed.txt'))
      })
    if (query === 'session previous') throw new Error('Provider unavailable')
    if (query === 'kb guide')
      return { items: [{ source: 'kb', id: 'guide', label: 'Guide' }], truncated: false }
    return filePage(`${query}.txt`)
  })
  const adapter = createComposerReferences(search)
  const input = await mountPicker(adapter)
  await act(async () => changeInput(input, '@closed'))
  await tick()
  await act(async () => {
    expect(press(input, 'Escape')).toBe(false)
    expect(search.mock.calls[0]?.[1].aborted).toBe(true)
    changeInput(input, '@closed')
  })
  await act(async () => finishClosed())
  expect(status()).toBe(composerLocaleCatalog.en['composer.reference.loading'])
  await tick()
  expect(search.mock.calls.map(([query]) => query)).toEqual(['closed', 'closed'])
  expect(search.mock.calls[1]?.[1].aborted).toBe(false)
  expect(option()?.textContent).toContain('closed.txt')
  await act(async () => {
    changeInput(input, '@next')
    adapter.clear()
  })
  await tick()
  expect(search.mock.calls.map(([query]) => query)).toEqual(['closed', 'closed'])
  expect(option()).toBeNull()
  await act(async () => changeInput(input, '@session previous'))
  await tick(119)
  expect(search.mock.calls.map(([query]) => query)).toEqual(['closed', 'closed'])
  await tick(1)
  expect(status()).toBe(composerLocaleCatalog.en['composer.reference.failed'])
  expect(option()).toBeNull()
  await act(async () => changeInput(input, '@kb guide'))
  await tick()
  expect(option()?.textContent).toContain('@kb Guide')
})

it('cancels for IME composition and searches the committed text at the usual delay', async () => {
  let finishOld!: () => void
  const search = vi.fn((query: string, _signal: AbortSignal) =>
    query === 'old'
      ? new Promise<ReturnType<typeof filePage>>((resolve) => {
          finishOld = () => resolve(filePage('old.txt'))
        })
      : Promise.resolve(filePage(`${query}.txt`)),
  )
  const adapter = createComposerReferences(search)
  const input = await mountPicker(adapter)
  await act(async () => changeInput(input, '@old'))
  await tick()
  await act(async () => {
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    changeInput(input, '@wen')
    expect(press(input, 'Enter', { isComposing: true })).toBe(true)
    expect(search.mock.calls[0]?.[1].aborted).toBe(true)
  })
  await act(async () => finishOld())
  await tick()
  expect(search.mock.calls.map(([query]) => query)).toEqual(['old'])
  expect(option()).toBeNull()
  await act(async () => {
    input.value = '@文件'
    input.setSelectionRange(3, 3)
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
  })
  await tick(119)
  expect(option()).toBeNull()
  await tick(1)
  expect(option()?.textContent).toContain('文件.txt')
  await act(async () => {
    expect(press(input, 'Enter', { keyCode: 229 })).toBe(true)
    expect(adapter.getSnapshot()).toEqual([])
    changeInput(input, '@文件 夹', 5, 'insertFromPaste')
    changeInput(input, '@文件 ', 4, 'deleteContentBackward')
  })
  await tick()
  expect(search.mock.calls.map(([query]) => query)).toEqual(['old', '文件', '文件 '])
})

it('enters a folder, returns to its parent, and selects its location with Tab', async () => {
  let finishFolder!: () => void
  const search = vi.fn(async (query: string, _signal: AbortSignal) => {
    if (query === 'src/')
      await new Promise<void>((resolve) => {
        finishFolder = resolve
      })
    return {
      items:
        query === ''
          ? [{ source: 'folder', id: 'src', label: 'src' }]
          : query === 'packages/'
            ? [{ source: 'folder', id: 'packages/@scope', label: 'packages/@scope' }]
            : filePage('src/main.ts').items,
      truncated: false,
    }
  })
  const adapter = createComposerReferences(search)
  const textarea = createRef<HTMLTextAreaElement>()
  const chooseFile = vi.fn(() => true)
  const edit = vi.fn((start: number, end: number, value: string) => {
    const input = textarea.current
    input?.setRangeText(value, start, end, 'end')
    // Match the composer's input notification after a programmatic edit.
    if (value.includes('@scope')) input?.dispatchEvent(new Event('input', { bubbles: true }))
  })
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
  await act(async () => {
    press(input, 'Enter')
    clickOption(option())
    expect(edit).toHaveBeenCalledTimes(1)
  })
  expect(input.value).toBe('@src/')
  await tick(121)
  const folderSignal = search.mock.calls.find(([query]) => query === 'src/')?.[1]
  expect(folderSignal?.aborted).toBe(false)
  await act(async () => {
    expect(press(input, 'Backspace')).toBe(false)
    expect(folderSignal?.aborted).toBe(true)
  })
  await act(async () => finishFolder())
  expect(input.value).toBe('@')
  await tick(121)
  await key('Tab')
  expect(chooseFile).toHaveBeenCalledWith('src', true, { start: 0, end: 1, query: '' })
  await type('@packages/')
  await key('Enter')
  expect(input.value).toBe('@"packages/@scope/')
  expect(search.mock.calls.filter(([query]) => query === '"packages/@scope/')).toHaveLength(1)
})
