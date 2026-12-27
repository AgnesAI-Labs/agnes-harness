/** @vitest-environment happy-dom */
import { createRegionRenderer, type RegionRenderer } from '@agnes/web-ui'
import { createElement, createRef, act as reactAct } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ComposerProps } from '../src/composer/contracts.js'
import { type DraftMention, mentionTokens } from '../src/composer/file-mentions.js'
import { parseSkillMentions } from '../src/composer/skill-mentions.js'
import {
  Composer,
  type ComposerDependencies,
  type ComposerHandle,
  type ComposerView,
} from '../src/composer.js'
import { webUnitsLocaleCatalog } from '../src/locales/index.js'
import { createComposerReferences, withFolders } from '../src/reference-picker.js'

function act(callback: () => void): void {
  const key = 'IS_REACT_ACT_ENVIRONMENT'
  const previous = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { value: true, writable: true, configurable: true })
  try {
    reactAct(callback)
  } finally {
    if (previous) Object.defineProperty(globalThis, key, previous)
    else Reflect.deleteProperty(globalThis, key)
  }
}

const dependencies: ComposerDependencies = {
  translate: (key, vars) =>
    (webUnitsLocaleCatalog['zh-CN'][key] ?? key).replace(/\{(\w+)\}/g, (match, name: string) =>
      vars && Object.hasOwn(vars, name) ? String(vars[name]) : match,
    ),
  ModelPicker: () => null,
  PermissionPicker: () => null,
  UsagePanel: () => null,
  isSubmitShortcut: (event) => event.key === 'Enter' && !event.shiftKey,
}

const ROOT = '/work/WorkLLM'
const view: ComposerView = {
  cancel: { disabled: true, hidden: true, label: '停止' },
  connected: true,
  configured: true,
  hasSession: true,
  hint: { kind: 'shortcut', text: '' },
  input: { disabled: false, placeholder: '' },
  loading: false,
  model: { accessibleName: 'model', disabled: false, label: 'model', options: [], pending: false },
  permission: { disabled: false, pending: false, selected: 'workspace' },
  sending: false,
  send: { disabled: false, label: '发送', mode: 'idle', title: '发送' },
  stopping: false,
  usage: undefined,
  workspace: { disabled: false, label: 'WorkLLM', title: ROOT, visible: false, root: ROOT },
}

const regions: RegionRenderer[] = []
function mount(overrides: Partial<ComposerProps> = {}) {
  const host = document.createElement('div')
  document.body.append(host)
  const region = createRegionRenderer(host)
  regions.push(region)
  const handle = createRef<ComposerHandle>()
  const props = {
    onCancel: vi.fn(),
    onDraftChange: vi.fn(),
    onError: vi.fn(),
    onSubmit: vi.fn(),
    onWorkspace: vi.fn(),
    onModelSelect: async () => false,
    onPermissionSelect: async () => false,
    ...overrides,
  }
  region.render(createElement(Composer, { ...props, ref: handle, dependencies, initialView: view }))
  region.flush()
  const prompt = host.querySelector<HTMLTextAreaElement>('#prompt')
  if (!prompt || !handle.current) throw new Error('composer did not mount')
  return { host, handle: handle.current, prompt, props }
}
function type(prompt: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(prompt, value)
  prompt.setSelectionRange(value.length, value.length)
  prompt.dispatchEvent(new Event('input', { bubbles: true }))
}
const press = (prompt: HTMLTextAreaElement, key: string) =>
  prompt.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))

afterEach(() => {
  for (const region of regions.splice(0)) region.unmount()
  document.body.replaceChildren()
})

const report = { path: `${ROOT}/fde-output/3-report.md`, name: '3-report.md', directory: false }
const portal = { path: `${ROOT}/boot portal.html`, name: 'boot portal.html', directory: false }
const folder = { path: `${ROOT}/fde-output`, name: 'fde-output', directory: true }

describe('file chips in the draft', () => {
  it('inserts a chip at the caret and sends a link to the real path with the readable anchor', async () => {
    const { host, handle, prompt } = mount()
    type(prompt, '看看这个')
    await vi.waitFor(() => expect(prompt.value).toBe('看看这个'))
    act(() => {
      prompt.setSelectionRange(2, 2)
      handle.mention(portal)
    })
    await vi.waitFor(() => expect(handle.getDraft()).toBe('看看  @boot portal.html  这个'))
    const chip = await vi.waitFor(() => {
      const found = host.querySelector<HTMLElement>('[data-testid="composer-file-mention"]')
      expect(found).toBeTruthy()
      return found as HTMLElement
    })
    // The chip shows the type icon and name; the full local path shows on hover.
    expect(chip.textContent).toContain('boot portal.html')
    expect(chip.querySelector('.composer-mention-at')?.textContent).toBe('@')
    expect(chip.title).toBe(portal.path)
    expect(chip.querySelector('svg')).toBeTruthy()
    expect(handle.getAttachmentBlocks()).toEqual([
      {
        type: 'resource_link',
        uri: 'file:///work/WorkLLM/boot%20portal.html',
        name: 'boot portal.html',
      },
    ])
  })

  it('names a folder with the folder MIME type and icon', async () => {
    const { host, handle } = mount()
    act(() => handle.mention(folder))
    await vi.waitFor(() => expect(handle.getDraft()).toBe('@fde-output  '))
    expect(host.querySelector('[data-testid="composer-file-mention"]')?.getAttribute('data-directory')).toBe(
      'true',
    )
    expect(handle.getAttachmentBlocks()).toEqual([
      {
        type: 'resource_link',
        uri: 'file:///work/WorkLLM/fde-output',
        name: 'fde-output',
        mimeType: 'inode/directory',
      },
    ])
  })

  it('takes a chip whole with Backspace or Delete, and with its remove button', async () => {
    const { host, handle, prompt } = mount()
    act(() => handle.mention(report))
    await vi.waitFor(() => expect(handle.getDraft()).toBe('@3-report.md  '))
    const [token] = mentionTokens(handle.getDraft(), [{ ...report, label: report.name }])
    if (!token) throw new Error('missing file mention token')
    prompt.setSelectionRange(token.start, token.start)
    press(prompt, 'ArrowRight')
    expect(prompt.selectionStart).toBe(token.end)
    prompt.setSelectionRange(token.end, token.end)
    press(prompt, 'ArrowLeft')
    expect(prompt.selectionStart).toBe(token.start)
    // Caret right after the chip's text: Backspace removes all of it.
    prompt.setSelectionRange(12, 12)
    press(prompt, 'Backspace')
    await vi.waitFor(() => expect(handle.getDraft()).toBe('  '))
    expect(handle.getAttachmentBlocks()).toEqual([])

    act(() => handle.mention(report))
    await vi.waitFor(() => expect(handle.getDraft()).toContain('@3-report.md'))
    const start = handle.getDraft().indexOf('@')
    prompt.setSelectionRange(start, start)
    press(prompt, 'Delete')
    await vi.waitFor(() => expect(handle.getDraft()).not.toContain('@3-report.md'))

    act(() => handle.mention(report))
    const remove = await vi.waitFor(() => {
      const found = host.querySelector<HTMLElement>('[data-testid="composer-file-mention-remove"]')
      expect(found?.getAttribute('aria-label')).toBe('移除 3-report.md')
      return found as HTMLElement
    })
    remove.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    await vi.waitFor(() => expect(handle.getDraft()).not.toContain('@3-report.md'))
    expect(handle.getAttachmentBlocks()).toEqual([])
  })

  it('reports a newly inserted file reference before React has rendered it', () => {
    const { handle } = mount()
    act(() => {
      handle.mention(report)
      expect(handle.getDraftReferences()).toEqual({ files: [report], skills: [] })
    })
  })

  it('drops a chip whose text was deleted, keeps one link per file and clears after sending', async () => {
    const { handle, prompt } = mount()
    act(() => handle.mention(report))
    act(() => handle.mention(portal))
    await vi.waitFor(() => expect(handle.getDraft()).toBe('@3-report.md  @boot portal.html  '))
    type(prompt, '只要 @boot portal.html 和 @boot portal.html')
    expect(handle.getAttachmentBlocks().map((block) => 'name' in block && block.name)).toEqual([
      'boot portal.html',
    ])
    act(() => handle.clearImageBlocks())
    expect(handle.getAttachmentBlocks()).toEqual([])
  })

  const a = { path: '/synthetic/a/demo.md', name: 'demo.md', directory: false }
  const b = { ...a, path: '/synthetic/b/demo.md' }
  const labeledB = { ...b, label: 'b/demo.md' } satisfies DraftMention
  const linkA = { type: 'resource_link', uri: 'file:///synthetic/a/demo.md', name: 'demo.md' }
  const linkB = { ...linkA, uri: 'file:///synthetic/b/demo.md' }

  it('gives back its chips when a failed send restores the draft and its blocks', async () => {
    const { handle } = mount()
    act(() => handle.setDraft('再看 @3-report.md'))
    act(() =>
      handle.restoreAttachmentBlocks([
        {
          type: 'resource_link',
          uri: 'file:///work/WorkLLM/fde-output/3-report.md',
          name: '3-report.md',
        },
      ]),
    )
    await vi.waitFor(() =>
      expect(handle.getAttachmentBlocks()).toEqual([
        {
          type: 'resource_link',
          uri: 'file:///work/WorkLLM/fde-output/3-report.md',
          name: '3-report.md',
        },
      ]),
    )

    act(() => handle.mention(a))
    act(() => handle.mention(b))
    const text = '@b/demo.md @demo.md'
    act(() => handle.setDraft(text))
    const blocks = handle.getAttachmentBlocks()
    expect(blocks).toEqual([linkB, linkA])
    act(() => {
      handle.setDraft('')
      handle.clearImageBlocks()
    })
    act(() => {
      handle.setDraft(text)
      handle.restoreAttachmentBlocks(blocks)
    })
    act(() => handle.setDraft('@demo.md'))
    expect(handle.getAttachmentBlocks()).toEqual([linkA])

    const other = mount({ initialDraft: '@b/demo.md' }).handle
    act(() => other.restoreAttachmentBlocks(blocks.slice(0, 1)))
    expect(other.getAttachmentBlocks()).toEqual([])
    act(() => {
      handle.clearImageBlocks()
      handle.setDraft('@b/demo.md')
      handle.restoreAttachmentBlocks(blocks.slice(0, 1).map((block) => ({ ...block })))
    })
    expect(handle.getAttachmentBlocks()).toEqual([])

    const [changed] = blocks
    if (changed?.type !== 'resource_link') throw new Error('missing file link')
    const uri = 'file:///synthetic/other/demo.md'
    Object.assign(changed, { uri })
    act(() => {
      handle.clearImageBlocks()
      handle.restoreAttachmentBlocks([changed])
    })
    expect(handle.getAttachmentBlocks()).toEqual([])
    act(() => handle.setDraft('@demo.md'))
    expect(handle.getAttachmentBlocks()).toEqual([{ ...linkB, uri }])
  })

  it('tells two files with the same name apart by their folder', () => {
    const one = { ...report, label: '3-report.md' } satisfies DraftMention
    const two = { ...report, path: `${ROOT}/other/3-report.md`, label: 'other/3-report.md' }
    expect(
      mentionTokens('@3-report.md 和 @other/3-report.md', [one, two]).map((token) => token.mention.path),
    ).toEqual([one.path, two.path])
    // `@3-report.md.bak` is not a chip.
    expect(mentionTokens('@3-report.md.bak', [one])).toEqual([])
  })

  it.each(['𠮷.ts', '\u0301.ts', '[id].tsx', '+1.ts', '2'])(
    'does not link a filename prefix ending before %s',
    (suffix) => {
      const prefix = { ...report, name: 'page', label: 'page' }
      expect(mentionTokens(`@page${suffix} @page，`, [prefix]).map(({ start }) => start)).toEqual([
        suffix.length + 6,
      ])
    },
  )

  it.each([
    [b, a],
    [a, b],
  ])('leaves the ambiguous short label unlinked regardless of saved order', (...files) => {
    const { host, handle } = mount({
      initialDraft: '@demo.md',
      initialDraftReferences: { files, skills: [] },
    })
    expect(handle.getDraft()).toBe('@demo.md')
    expect(handle.getAttachmentBlocks()).toEqual([])
    expect(host.querySelector('[data-testid="composer-reselect-files"]')?.textContent).toContain('重新选择')
  })

  it('restores a partial legacy draft by an unambiguous path suffix', () => {
    const nested = { ...b, path: '/nested/b/demo.md' }
    const { handle } = mount({
      initialDraft: '@b/demo.md',
      initialDraftReferences: { files: [b, a], skills: [] },
    })
    expect(handle.getAttachmentBlocks()).toEqual([linkB])
    act(() => handle.restoreDraftReferences({ files: [nested, b], skills: [] }))
    expect(handle.getAttachmentBlocks()).toEqual([])
  })

  it.each([
    ['@b/demo.md', [labeledB], [linkB], '@b/demo.md', linkB],
    ['@b/demo.md @demo.md @b/demo.md', [labeledB, a], [linkB, linkA], '@demo.md', linkA],
  ] as const)(
    'keeps same-name files distinct after editing and reloading %s',
    (text, files, links, remaining, link) => {
      const { handle, prompt } = mount()
      act(() => handle.mention(a))
      act(() => handle.mention(b))
      expect(handle.getDraft()).toBe('@demo.md  @b/demo.md  ')
      act(() => type(prompt, text))
      expect(handle.getAttachmentBlocks()).toEqual(links)
      const saved = handle.getDraftReferences()
      const restored = mount({ initialDraft: text, initialDraftReferences: saved }).handle
      act(() => restored.setDraft(remaining))
      expect(restored.getAttachmentBlocks()).toEqual([link])
      expect(saved.files).toEqual(files)
      act(() => handle.restoreDraftReferences(restored.getDraftReferences()))
      act(() => handle.setDraft(`${remaining} @demo.md.bak @other/demo.md`))
      expect(handle.getAttachmentBlocks()).toEqual([link])

      // The old writer saved files in text order and kept only path, name and directory.
      const legacyReferences = {
        files: files.map(({ path, name, directory }) => ({ path, name, directory })),
        skills: [],
      }
      const reopened = mount({ initialDraft: text, initialDraftReferences: legacyReferences }).handle
      act(() => {
        handle.setDraft(text)
        handle.clearImageBlocks()
      })
      expect(handle.getAttachmentBlocks()).toEqual([])
      act(() => handle.restoreDraftReferences(legacyReferences))
      for (const draft of [reopened, handle]) {
        expect(draft.getAttachmentBlocks()).toEqual(links)
        expect(draft.getDraftReferences()).toEqual(saved)
        act(() => draft.setDraft(remaining))
        expect(draft.getAttachmentBlocks()).toEqual([link])
      }
    },
  )

  it('restores only valid path labels and updates them even when the path stays the same', () => {
    const { handle } = mount({
      initialDraft: '@demo.md @b/demo.md',
      initialDraftReferences: { files: [a, b], skills: [] },
    })
    expect(handle.getAttachmentBlocks()).toEqual([linkA, linkB])
    // A typed path before the first saved reference cannot be the second saved file.
    const legacy = { files: [b, a], skills: [] }
    act(() => {
      handle.setDraft('@a/demo.md @b/demo.md @demo.md')
      handle.restoreDraftReferences(legacy)
    })
    expect(handle.getAttachmentBlocks()).toEqual([linkB, linkA])
    act(() => handle.setDraft('@demo.md'))
    expect(handle.getAttachmentBlocks()).toEqual([linkA])
    // Both possible assignments now fit the saved order. Leave uncertain text unlinked.
    act(() => {
      handle.setDraft('@b/demo.md @demo.md @a/demo.md')
      handle.restoreDraftReferences(legacy)
    })
    expect(handle.getAttachmentBlocks()).toEqual([])
    // A hand-typed path alongside a saved short label does not rebind the file.
    act(() => {
      handle.setDraft('@b/demo.md @demo.md')
      handle.restoreDraftReferences({ files: [b], skills: [] })
    })
    expect(handle.getAttachmentBlocks()).toEqual([linkB])
    act(() => handle.setDraft('@b/demo.md'))
    expect(handle.getAttachmentBlocks()).toEqual([])
    act(() => handle.restoreDraftReferences({ files: [b], skills: [] }))
    expect(handle.getAttachmentBlocks()).toEqual([linkB])
    const windows = { ...b, path: 'C:\\synthetic\\b\\demo.md' }
    for (const label of ['b/demo.md', 'synthetic/b/demo.md', windows.path, 'demo.md']) {
      act(() => {
        handle.setDraft(`@${label}`)
        handle.restoreDraftReferences({ files: [{ ...windows, label }], skills: [] })
      })
      expect(handle.getAttachmentBlocks()).toEqual([{ ...linkB, uri: 'file:///C:/synthetic/b/demo.md' }])
    }
    for (const label of ['renamed.md', 'c/b/demo.md', 'a/demo.md', 'b\\demo.md']) {
      act(() => {
        handle.setDraft(`@${label}`)
        handle.restoreDraftReferences({ files: [{ ...windows, label }], skills: [] })
      })
      expect(handle.getAttachmentBlocks()).toEqual([])
    }
    act(() => {
      handle.setDraft('@b/demo.md')
      handle.restoreDraftReferences({ files: [{ ...b, label: 'synthetic/b/demo.md' }], skills: [] })
    })
    expect(handle.getAttachmentBlocks()).toEqual([])
    const nested = { ...b, path: '/synthetic/c/b/demo.md' }
    act(() => {
      handle.setDraft('@b/demo.md')
      handle.restoreDraftReferences({ files: [a, nested, labeledB], skills: [] })
    })
    expect(handle.getAttachmentBlocks()).toEqual([linkB])
    const first = { ...labeledB }
    act(() =>
      handle.restoreDraftReferences({ files: [first, { ...nested, label: first.label }], skills: [] }),
    )
    first.path = a.path
    expect(handle.getAttachmentBlocks()).toEqual([linkB])
  })
})

describe('skill chips in the draft', () => {
  it('renders restored references and reads replacements synchronously for the same text', async () => {
    const skill = { name: 'review-notes', description: 'Review project notes' }
    const initial = { files: [report], skills: [skill] }
    const { host, handle } = mount({
      initialDraft: '@3-report.md  $review-notes  ',
      initialDraftReferences: initial,
    })
    await vi.waitFor(() => expect(host.querySelector('[data-testid="composer-file-mention"]')).toBeTruthy())
    expect(host.querySelector('[data-testid="composer-skill-mention"]')).toBeTruthy()
    expect(handle.getDraftReferences()).toEqual(initial)

    const otherReport = { ...report, path: `${ROOT}/other/3-report.md` }
    const files = [otherReport]
    const skills = [{ ...skill, description: 'Review other notes' }]
    act(() => {
      handle.restoreDraftReferences({ files, skills: initial.skills })
      expect(handle.getDraftReferences()).toEqual({ files, skills: initial.skills })
      handle.restoreDraftReferences({ files, skills })
      expect(handle.getDraftReferences()).toEqual({ files, skills })
    })
    expect(host.querySelector('[data-testid="composer-file-mention"]')?.getAttribute('title')).toBe(
      otherReport.path,
    )
    expect(handle.getDraftReferences()).toEqual({ files, skills })
  })

  it.each([
    ['$foo $bar', ['foo', 'foo $bar', 'bar'], ['foo $bar']],
    ['x$foo $bar.bak $foo-bar $bar/path', [], []],
    ['x$foo\t$bar,\n$foo!', ['foo', 'bar'], ['bar', 'foo']],
    ['plain text', [], []],
  ] as const)(
    'saves complete skills independently and displays non-overlapping chips in %s',
    (text, saved, shown) => {
      const skills = ['foo', 'foo $bar', 'bar'].map((name) => ({ name }))
      const { host, handle } = mount({ initialDraftReferences: { files: [], skills } })
      act(() => {
        handle.setDraft(text)
        expect(handle.getDraftReferences().skills.map((skill) => skill.name)).toEqual(saved)
      })
      const chips = host.querySelectorAll('[data-testid="composer-skill-mention"]')
      expect(Array.from(chips, (chip) => chip.getAttribute('aria-label'))).toEqual(
        shown.map((name) => `打开技能详情: ${name}`),
      )
    },
  )

  it('only decorates complete selected skill names', () => {
    expect(parseSkillMentions('用 $review-notes 和 $review-notes.bak', ['review-notes']).tokens).toEqual([
      { start: 2, end: 15, name: 'review-notes' },
    ])
  })

  it('renders a selected skill as a sparkle marker while preserving its explicit draft text', async () => {
    const { host, handle, prompt } = mount({
      skills: { list: async () => [{ name: 'review-notes', description: 'Review project notes' }] },
    })
    type(prompt, '$review')
    const option = await vi.waitFor(() => {
      const found = host.querySelector<HTMLButtonElement>('[data-testid="skill-option"]')
      expect(found).toBeTruthy()
      return found as HTMLButtonElement
    })
    expect(option.textContent).toContain('review-notes')
    expect(option.textContent).not.toContain('$review-notes')
    act(() => option.click())
    await vi.waitFor(() => expect(handle.getDraft()).toBe('$review-notes  '))
    const chip = await vi.waitFor(() => {
      const found = host.querySelector<HTMLElement>('[data-testid="composer-skill-mention"]')
      expect(found).toBeTruthy()
      return found as HTMLElement
    })
    expect(chip.textContent).toContain('review-notes')
    expect(chip.textContent).not.toContain('$')
    expect(chip.querySelector('svg')).toBeTruthy()
    // A real button: the keyboard can reach it and Enter / Space open the details like a click.
    expect(chip.tagName).toBe('BUTTON')
    expect(chip.getAttribute('aria-label')).toContain('review-notes')
    act(() => chip.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await vi.waitFor(() =>
      expect(document.body.querySelector('[data-testid="composer-skill-detail"]')?.textContent).toContain(
        'Review project notes',
      ),
    )
    const [token] = parseSkillMentions(handle.getDraft(), ['review-notes']).tokens
    if (!token) throw new Error('missing skill mention token')
    prompt.setSelectionRange(token.start, token.start)
    press(prompt, 'ArrowRight')
    expect(prompt.selectionStart).toBe(token.end)
    prompt.setSelectionRange(token.end, token.end)
    press(prompt, 'ArrowLeft')
    expect(prompt.selectionStart).toBe(token.start)
    press(prompt, 'Delete')
    await vi.waitFor(() => expect(handle.getDraft()).toBe('  '))
  })
})

describe('@ picker', () => {
  it('lists matching folders ahead of files', () => {
    expect(
      withFolders(
        {
          items: [
            { source: 'file', id: 'fde-output/crm/3-report.md', label: 'fde-output/crm/3-report.md' },
            { source: 'session', id: 's1', label: 'fde 会话' },
          ],
          truncated: false,
        },
        'fde',
      ).items.map((item) => `${item.source}:${item.id}`),
    ).toEqual(['folder:fde-output', 'file:fde-output/crm/3-report.md', 'session:s1'])
  })

  it('turns a chosen workspace file into a chip in place of the typed @query', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const references = createComposerReferences(async () => ({
        items: [{ source: 'file', id: 'fde-output/3-report.md', label: 'fde-output/3-report.md' }],
        truncated: false,
      }))
      const { host, handle, prompt, props } = mount({ references })
      type(prompt, '总结 @rep')
      await vi.advanceTimersByTimeAsync(150)
      const options = await vi.waitFor(() => {
        const found = [...host.querySelectorAll<HTMLElement>('[data-testid="reference-option"]')]
        expect(found.length).toBe(1)
        return found
      })
      // Up and down move, Enter picks: the keyboard stays in the textarea.
      press(prompt, 'ArrowDown')
      press(prompt, 'Enter')
      // The next Enter submits even before React commits the picker closing.
      press(prompt, 'Enter')
      expect(props.onSubmit).toHaveBeenCalledTimes(1)
      expect(options).toHaveLength(1)
      await vi.waitFor(() => expect(handle.getDraft()).toBe('总结  @3-report.md  '))
      // A file is a chip and a link, not a content reference.
      expect(references.getSnapshot()).toEqual([])
      expect(handle.getAttachmentBlocks()).toEqual([
        {
          type: 'resource_link',
          uri: 'file:///work/WorkLLM/fde-output/3-report.md',
          name: '3-report.md',
        },
      ])
      // Typing after the chip does not reopen the picker on the chip's own `@`.
      type(prompt, '总结 @3-report.md 里的结论')
      await vi.advanceTimersByTimeAsync(150)
      expect(host.querySelector('.reference-popup')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('voice handle', () => {
  it('inserts text at the caret like a paste and reports the draft', async () => {
    const { handle, prompt, props } = mount()
    type(prompt, 'abcd')
    await vi.waitFor(() => expect(prompt.value).toBe('abcd'))
    act(() => {
      prompt.setSelectionRange(2, 2)
      handle.insertText?.('你好')
    })
    await vi.waitFor(() => expect(handle.getDraft()).toBe('ab你好cd'))
    expect(props.onDraftChange).toHaveBeenLastCalledWith('ab你好cd')
  })

  it('submits once like the send button even right after an insert, and not when send is disabled', async () => {
    const { handle, props } = mount()
    let sent: boolean | undefined
    act(() => {
      handle.insertText?.('hi')
      sent = handle.submit?.()
    })
    expect(sent).toBe(true)
    await vi.waitFor(() => expect(props.onSubmit).toHaveBeenCalledTimes(1))
    // The host's submit reads the draft the insert produced, not the previous one.
    expect(handle.getDraft()).toBe('hi')
    act(() => handle.render({ ...view, send: { ...view.send, disabled: true } }))
    act(() => {
      sent = handle.submit?.()
    })
    expect(sent).toBe(false)
    act(() => handle.render(view))
    act(() => {
      handle.setDraft('  ')
      sent = handle.submit?.()
    })
    expect(sent).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(props.onSubmit).toHaveBeenCalledTimes(1)
  })

  it('renders beforeSend immediately before send and hides it when read-only', () => {
    const { host, handle } = mount({
      slots: {
        beforeSend: createElement('span', { id: 'voice-slot' }),
        sessionControls: createElement('span', { id: 'session-action-slot' }),
        model: createElement('span', { id: 'model-extension-slot' }),
      },
    })
    expect(host.querySelector('#session-action-slot')).toBeTruthy()
    for (const state of [
      { loading: true },
      { readOnly: true },
      { connected: false },
      { hasSession: false },
    ]) {
      act(() => handle.render({ ...view, ...state }))
      expect(host.querySelector('#session-action-slot')).toBeNull()
      expect(host.querySelector('#model-extension-slot')).toBeTruthy()
    }
    act(() => handle.render(view))
    expect(host.querySelector('#session-action-slot')).toBeTruthy()
    const send = host.querySelector(
      '.composer-controls > .agh-tooltip-anchor[role="group"] > button#send[type="submit"]',
    )
    expect(send?.parentElement?.previousElementSibling?.id).toBe('voice-slot')
    act(() => handle.render({ ...view, readOnly: true }))
    expect(host.querySelector('#voice-slot')).toBeNull()
  })
})
