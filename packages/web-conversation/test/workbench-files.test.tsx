/** @vitest-environment happy-dom */
import { readFileSync } from 'node:fs'
import { URL as NodeURL } from 'node:url'
import {
  type SessionWorkspaceEntry as Entry,
  META_KEY,
  rpcError,
  type SessionWorkspaceChangeSummaryResult,
  type SessionWorkspaceChangesResult,
  type SessionWorkspaceReadResult,
} from '@agnes/protocol'
import {
  createClient,
  memoryJournal,
  parseMessage,
  Session,
  type WebSocketLike,
  wsTransport,
} from '@agnes/sdk'
import { fileViewerActions, pluginSession } from '@agnes/web-client'
import { createCatalogTranslator, renderRegion, unmountRegion } from '@agnes/web-ui'
import { HTML_PREVIEW_FRAME } from '@agnes/web-ui/conversation'
import type { Window as HappyWindow } from 'happy-dom'
import { flushSync } from 'react-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangesPanel, ReviewFileAction } from '../src/workbench/changes-panel.js'
import { workbenchSessionView } from '../src/workbench/file-read-scope.js'
import { fileType, formatSize, renderedKind } from '../src/workbench/file-types.js'
import {
  FILE_TABS_KEY,
  FilesPanel,
  MAX_FILE_TABS,
  TREE_DEFAULT,
  TREE_WIDTH_KEY,
  WRAP_KEY,
} from '../src/workbench/files-panel.js'
import { workbenchLocaleCatalog } from '../src/workbench/locales.js'
import { changesCount } from '../src/workbench/tab-counts.js'
import { act, deferred } from './workbench-act.js'

const TEXT: Record<string, string> = {
  'portal.html': '<!doctype html>\n<h1>Hi</h1>',
  'story.md': '# Story\n\nOnce.',
  'scene.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
  'main.ts': 'const a = 1\nconst b = "a very long line"\nexport { a, b }',
  'src/util.ts': 'export const util = 1',
}

function fakeSession({
  entries = {
    '': [
      { name: 'src', kind: 'directory' },
      { name: 'main.ts', kind: 'file' },
      { name: 'portal.html', kind: 'file' },
      { name: 'scene.svg', kind: 'file' },
      { name: 'story.md', kind: 'file' },
      { name: 'logo.png', kind: 'file' },
    ],
    src: [{ name: 'util.ts', kind: 'file' }],
  } as Record<string, Entry[]>,
  truncated = false,
  changes = true,
  read,
}: {
  entries?: Record<string, Entry[]>
  truncated?: boolean
  changes?: boolean
  read?: (path: string) => object
} = {}) {
  return {
    id: 's',
    workspaceList: vi.fn(async (path: string) => ({
      path,
      truncated,
      gitStatus: 'available',
      revision: 'r',
      observedAt: '2026-10-14T00:00:00Z',
      entries: entries[path] ?? [],
    })),
    workspaceRead: vi.fn(async (path: string) => ({
      path,
      revision: `rev-${path}`,
      observedAt: '2026-10-14T09:05:00Z',
      size: 2048,
      binary: false,
      truncated: false,
      text: TEXT[path] ?? '',
      ...read?.(path),
    })),
    ...(changes
      ? {
          workspaceChanges: vi.fn(async () => ({
            scope: 'session',
            files: [
              { path: 'portal.html', kind: 'added', added: 12, removed: 0 },
              { path: 'main.ts', kind: 'modified', added: 3, removed: 1 },
            ],
          })),
        }
      : {}),
  } as unknown as Session & { workspaceChanges?: ReturnType<typeof vi.fn> }
}

// happy-dom does not parse cascade layers; keep the production rules inside the app layer.
const panelCss = readFileSync(
  new NodeURL('../../web/public/styles/22-session-dock.css', import.meta.url),
  'utf8',
)
  .replace(/^@layer app \{/, '')
  .replace(/\}\s*$/, '')
let styles: HTMLStyleElement
let host: HTMLElement
let observedWidth = 0
class FakeResizeObserver {
  constructor(private readonly callback: (entries: { contentRect: { width: number } }[]) => void) {}
  observe() {
    this.callback([{ contentRect: { width: observedWidth } }])
  }
  unobserve() {}
  disconnect() {}
}

const fetchSettings = (window as unknown as HappyWindow).happyDOM.settings.fetch
let previousInterceptor: typeof fetchSettings.interceptor
beforeEach(() => {
  previousInterceptor = fetchSettings.interceptor
  fetchSettings.interceptor = {
    async beforeAsyncRequest({ request, window: frame }) {
      if (request.url !== new URL(HTML_PREVIEW_FRAME, window.location.href).href) {
        throw new Error(`Unexpected request: ${request.url}`)
      }
      return new frame.Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } })
    },
  }
  styles = document.createElement('style')
  styles.textContent = panelCss
  document.head.append(styles)
  observedWidth = 0
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  localStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
})
afterEach(() => {
  try {
    unmountRegion(host)
  } finally {
    fetchSettings.interceptor = previousInterceptor
  }
  host.remove()
  styles.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function mount(session: Session, extra: Record<string, unknown> = {}, headerId = '') {
  const context = {
    t: createCatalogTranslator(workbenchLocaleCatalog, 'en'),
    data: { session, disabled: false, mention: vi.fn(), workspace: { name: 'WorkLLM', path: '/w' } },
    ...extra,
  }
  renderRegion(host, <FilesPanel context={context} headerId={headerId} />)
  return context
}
const q = (selector: string) => host.querySelector(selector) as HTMLElement | null
const qa = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)]
const click = (selector: string) => flushSync(() => (q(selector) as HTMLElement).click())
async function open(path: string) {
  await vi.waitFor(() => expect(q(`[data-path="${path}"]`)).not.toBeNull())
  click(`[data-path="${path}"]`)
  await vi.waitFor(() => expect(q('[data-testid="file-meta"] time')?.title).toBe(`rev-${path}`))
}
function type(selector: string, value: string) {
  const input = q(selector) as HTMLInputElement
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('file type mapping', () => {
  it('labels known extensions, greys out unknown ones and offers rendering only for existing renderers', () => {
    expect(fileType('index.HTML')).toEqual({ label: 'HTML', tone: 'html' })
    expect(fileType('a.css')?.tone).toBe('css')
    expect(fileType('a.mjs')).toEqual({ label: 'JS', tone: 'js' })
    expect(fileType('a.tsx')).toEqual({ label: 'TSX', tone: 'ts' })
    expect(fileType('package.json')?.tone).toBe('json')
    expect(fileType('README.md')).toEqual({ label: 'MD', tone: 'md' })
    expect(fileType('logo.svg')?.tone).toBe('svg')
    expect(fileType('photo.jpeg')).toEqual({ label: 'JPG', tone: 'image' })
    expect(fileType('Makefile')).toBeUndefined()
    expect(fileType('.env')).toBeUndefined()
    expect(fileType('archive.xyz')).toBeUndefined()
    expect(renderedKind('site/index.html')).toBe('html')
    expect(renderedKind('notes.markdown')).toBe('markdown')
    expect(renderedKind('art/scene.svg')).toBe('svg')
    expect(renderedKind('photo.png')).toBeUndefined()
    expect(renderedKind('main.ts')).toBeUndefined()
    expect(formatSize(512)).toBe('512 B')
    expect(formatSize(2048, 'en')).toBe('2 KB')
    expect(formatSize(1.5 * 1024 * 1024, 'en')).toBe('1.5 MB')
  })
})

describe('FilesPanel layout', () => {
  it.each([
    ['en', 320],
    ['en', 900],
    ['zh-CN', 320],
    ['zh-CN', 900],
  ] as const)('gives the tree the empty panel and opens a file in %s at %ipx', async (locale, width) => {
    observedWidth = width
    mount(fakeSession(), { t: createCatalogTranslator(workbenchLocaleCatalog, locale) })
    await vi.waitFor(() => expect(q('[data-path="main.ts"]')).not.toBeNull())
    expect(q('[data-testid="files-panel"]')?.dataset.layout).toBe('stacked')
    expect(q('[data-testid="files-divider"]')).toBeNull()
    expect(q('[data-testid="files-choose"]')).toBeNull()
    expect(q('.workbench-file-preview')).toBeNull()
    expect(q('.workbench-files-body')?.children).toHaveLength(1)
    expect(q('.workbench-files-body')?.firstElementChild).toBe(q('[data-testid="files-tree"]'))
    expect(getComputedStyle(q('[data-testid="files-panel"]') as HTMLElement).height).toBe('100%')
    expect(getComputedStyle(q('.workbench-files-body') as HTMLElement).flexGrow).toBe('1')
    expect(getComputedStyle(q('[data-testid="files-tree"]') as HTMLElement).flexGrow).toBe('1')
    expect(getComputedStyle(q('.workbench-tree-scroll') as HTMLElement).overflow).toBe('auto')
    expect(host.textContent).not.toMatch(/Choose a file|选一个文件查看内容|A created · M|本次会话新建 A/)
    await open('main.ts')
    expect(q('[data-testid="file-preview"]')?.textContent).toBe(TEXT['main.ts'])
    expect(q('[data-testid="files-panel"]')?.dataset.layout).toBe(width >= 640 ? 'split' : 'stacked')
    expect(q('[data-testid="files-divider"]') !== null).toBe(width >= 640)
  })

  it('splits from 640px, sizes the tree at 250px and persists divider drags and arrow keys', async () => {
    observedWidth = 900
    mount(fakeSession())
    await open('main.ts')
    await vi.waitFor(() => expect(q('[data-testid="files-panel"]')?.dataset.layout).toBe('split'))
    const panel = q('[data-testid="files-panel"]') as HTMLElement
    expect(panel.style.getPropertyValue('--workbench-tree-width')).toBe(`${TREE_DEFAULT}px`)
    const divider = q('[data-testid="files-divider"]') as HTMLElement
    expect(divider.getAttribute('role')).toBe('separator')
    flushSync(() => divider.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 250 })))
    flushSync(() => divider.dispatchEvent(new PointerEvent('pointermove', { clientX: 330 })))
    expect(panel.style.getPropertyValue('--workbench-tree-width')).toBe('330px')
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBeNull()
    flushSync(() => divider.dispatchEvent(new PointerEvent('pointerup', { clientX: 330 })))
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('330')
    flushSync(() => divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })))
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('314')
    // The preview keeps its minimum: the tree cannot be dragged past the panel width.
    flushSync(() => divider.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 0 })))
    flushSync(() => divider.dispatchEvent(new PointerEvent('pointerup', { clientX: 5000 })))
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe('620')
    flushSync(() => divider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe(String(TREE_DEFAULT))
  })

  it('restores a stored width and survives storage that throws', async () => {
    observedWidth = 900
    localStorage.setItem(TREE_WIDTH_KEY, '300')
    mount(fakeSession())
    await open('main.ts')
    await vi.waitFor(() => expect(q('[data-testid="files-panel"]')?.dataset.layout).toBe('split'))
    expect(q('[data-testid="files-panel"]')?.style.getPropertyValue('--workbench-tree-width')).toBe('300px')
    unmountRegion(host)
    const getItem = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    try {
      mount(fakeSession())
      await open('main.ts')
      await vi.waitFor(() => expect(q('[data-testid="files-divider"]')).not.toBeNull())
      const panel = q('[data-testid="files-panel"]') as HTMLElement
      expect(panel.style.getPropertyValue('--workbench-tree-width')).toBe(`${TREE_DEFAULT}px`)
      const divider = q('[data-testid="files-divider"]') as HTMLElement
      flushSync(() =>
        divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })),
      )
      expect(panel.style.getPropertyValue('--workbench-tree-width')).toBe(`${TREE_DEFAULT + 16}px`)
      expect(setItem).toHaveBeenCalled()
    } finally {
      getItem.mockRestore()
      setItem.mockRestore()
    }
  })
})

describe('FilesPanel tree', () => {
  it.each(['en', 'zh-CN'] as const)(
    'labels A / M badges and highlights the selection in %s',
    async (locale) => {
      const t = createCatalogTranslator(workbenchLocaleCatalog, locale)
      mount(fakeSession(), { t })
      await vi.waitFor(() =>
        expect(q('[data-path="portal.html"] [data-testid="file-change-badge"]')).not.toBeNull(),
      )
      expect(q('[data-path="portal.html"] .workbench-file-type')?.textContent).toBe('HTML')
      expect(q('[data-path="portal.html"] .workbench-file-type')?.dataset.tone).toBe('html')
      expect(q('[data-path="story.md"] .workbench-file-type')?.textContent).toBe('MD')
      expect(q('[data-path="src"] .workbench-file-type')).toBeNull()
      expect(q('[data-path="src"] .workbench-file-icon')).not.toBeNull()
      const added = q('[data-path="portal.html"] [data-testid="file-change-badge"]') as HTMLElement
      expect(added.dataset.kind).toBe('added')
      expect(added.title).toBe(locale === 'en' ? 'Created in this session' : '本次会话新建')
      expect(added.querySelector('.agh-visually-hidden')?.textContent).toBe(added.title)
      const modified = q('[data-path="main.ts"] [data-testid="file-change-badge"]') as HTMLElement
      expect(modified.dataset.kind).toBe('modified')
      expect(modified.title).toBe(locale === 'en' ? 'Modified in this session' : '本次会话修改')
      expect(modified.querySelector('.agh-visually-hidden')?.textContent).toBe(modified.title)
      expect(modified.querySelector('[aria-hidden]')?.textContent).toBe('M')
      expect(q('[data-path="story.md"] [data-testid="file-change-badge"]')).toBeNull()
      click('[data-path="story.md"]')
      expect(q('[data-path="story.md"]')?.getAttribute('aria-pressed')).toBe('true')
      expect(q('[data-path="main.ts"]')?.getAttribute('aria-pressed')).toBe('false')
    },
  )

  it('shows no marks when the change list is unavailable', async () => {
    mount(fakeSession({ changes: false }))
    await vi.waitFor(() => expect(q('[data-path="portal.html"]')).not.toBeNull())
    expect(q('[data-testid="file-change-badge"]')).toBeNull()
  })

  it('filters loaded entries by name, keeps folders that hold a match and says when nothing matches', async () => {
    mount(fakeSession())
    await vi.waitFor(() => expect(q('[data-path="src"]')).not.toBeNull())
    click('[data-path="src"]')
    await vi.waitFor(() => expect(q('[data-path="src/util.ts"]')).not.toBeNull())
    expect(q('.workbench-files-summary')?.textContent).toContain('7 shown')
    type('[data-testid="files-filter"]', 'UTIL')
    expect(q('[data-path="src"]')).not.toBeNull()
    expect(q('[data-path="src/util.ts"]')).not.toBeNull()
    expect(q('[data-path="main.ts"]')).toBeNull()
    expect(q('.workbench-files-summary')?.textContent).toContain('2 shown')
    type('[data-testid="files-filter"]', 'src')
    expect(q('[data-path="src/util.ts"]')).not.toBeNull()
    type('[data-testid="files-filter"]', 'nothing-here')
    expect(q('[data-testid="workspace-file"]')).toBeNull()
    expect(host.textContent).toContain('No open folder has a matching file.')
    type('[data-testid="files-filter"]', '')
    expect(q('[data-path="main.ts"]')).not.toBeNull()
  })

  it.each(['en', 'zh-CN'] as const)(
    'opens visibility rules from the header menu in %s and keeps footer notices',
    async (locale) => {
      const header = document.createElement('div')
      header.id = 'files-test-header'
      document.body.append(header)
      const t = createCatalogTranslator(workbenchLocaleCatalog, locale)
      try {
        mount(fakeSession({ truncated: true }), { t }, header.id)
        await vi.waitFor(() => expect(q('[data-testid="files-truncated"]')).not.toBeNull())
        expect(q('[data-testid="files-truncated"]')?.textContent).toBe(t('workbench.files.truncated'))
        expect(q('.workbench-files-summary')?.textContent).toBe(t('workbench.files.summary', { count: 6 }))
        expect(q('.workbench-files-footer button, .workbench-files-footer a')).toBeNull()
        expect(q('[data-testid="files-rules-text"]')).toBeNull()
        const more = header.querySelector('[data-testid="files-more"]') as HTMLElement
        const rulesItem = () => document.querySelector<HTMLElement>('[data-testid="files-rules"]')
        for (const shown of [true, false]) {
          flushSync(() => more.click())
          await vi.waitFor(() => expect(rulesItem()?.getAttribute('role')).toBe('menuitem'))
          expect(rulesItem()?.textContent).toBe(t('workbench.files.scope'))
          flushSync(() => rulesItem()?.click())
          await vi.waitFor(() => expect(more.getAttribute('aria-expanded')).toBe('false'))
          if (shown)
            expect(q('[data-testid="files-rules-text"]')?.textContent).toBe(t('workbench.files.ignore'))
          else expect(q('[data-testid="files-rules-text"]')).toBeNull()
        }
        expect(q('.workbench-files-footer button, .workbench-files-footer a')).toBeNull()
      } finally {
        unmountRegion(host)
        header.remove()
      }
    },
  )
})

describe('FilesPanel preview', () => {
  it('puts path, size, read time and mention in one header and numbers the source lines', async () => {
    const context = mount(fakeSession())
    await open('main.ts')
    const header = q('[data-testid="file-header"]') as HTMLElement
    expect(header.querySelector('.workbench-file-crumb')?.textContent).toBe('WorkLLM/main.ts')
    // Paths are names, not prose: translation leaves the crumb, tree row and tab untouched.
    expect(header.querySelector('.workbench-file-crumb')?.getAttribute('translate')).toBe('no')
    expect(q('[data-path="main.ts"] .workbench-file-name')?.getAttribute('translate')).toBe('no')
    expect(q('[data-testid="file-meta"]')?.textContent).toMatch(/^2 KB · Read at /)
    expect(q('[data-testid="file-view-mode"]')).toBeNull()
    const pre = q('[data-testid="file-preview"]') as HTMLElement
    expect(pre.querySelectorAll('.workbench-code-line')).toHaveLength(3)
    expect(pre.textContent).toBe(TEXT['main.ts'])
    expect(pre.style.getPropertyValue('--workbench-gutter')).toBe('2ch')
    expect(pre.querySelector('.workbench-code-keyword')?.textContent).toBe('const')
    expect(pre.dataset.wrap).toBeUndefined()
    click('[data-testid="file-mention"]')
    expect((context.data as { mention: ReturnType<typeof vi.fn> }).mention).toHaveBeenCalledWith('main.ts')
    expect(q('[data-testid="file-mention"]')?.getAttribute('aria-label')).toBe('Mention in prompt')
  })

  it('keeps large sources searchable as complete text with a bounded, non-text gutter', async () => {
    observedWidth = 320
    const sources = {
      'rows.ts': '1234567890123456789\n'.repeat(20_000).slice(0, -1),
      'short.ts': 'x\n'.repeat(200_000).slice(0, -1),
      'single.ts': '<img src=x>'.padEnd(399_999, 'x'),
      'empty.ts': '\n'.repeat(500_000),
      'dense.ts': 'x\n'.repeat(10_000),
      'boundary.ts': `${'x\r\n'.repeat(3071)}before\u{1F600}\r\n\u{1F642}after\r\nlast`,
      'trailing.ts': '\r\n'.repeat(6144),
    }
    mount(
      fakeSession({
        entries: { '': Object.keys(sources).map((name) => ({ name, kind: 'file' })) },
        read: (path) => {
          const text = sources[path as keyof typeof sources]
          return { text, size: new TextEncoder().encode(text).length }
        },
      }),
    )
    for (const [path, text] of Object.entries(sources)) {
      await open(path)
      const pre = q('[data-testid="file-preview"]') as HTMLElement
      expect(pre.querySelectorAll('*').length, path).toBeLessThan(256)
      expect(pre.textContent === text, path).toBe(true)
      const blocks = qa('.workbench-code-text > span').map((span) => span.textContent)
      expect(blocks.join('') === text, path).toBe(true)
      expect(
        blocks.every((block) => block && block.replace(/\n$/, '').split('\n').length <= 3072),
        path,
      ).toBe(true)
      expect(
        blocks.slice(0, -1).every((block) => block?.endsWith('\n')),
        path,
      ).toBe(true)
      expect(pre.querySelector('img')).toBeNull()
      expect(pre.querySelector('[data-line="1"]')?.closest('[aria-hidden="true"]')?.textContent).toBe('')
      expect(pre.tabIndex).toBe(0)
      expect(pre.getAttribute('aria-label')).toBe('Read-only file preview')
      expect(pre.style.getPropertyValue('--workbench-gutter')).toBe(
        `${String(text.split('\n').length).length + 1}ch`,
      )
      const range = document.createRange()
      range.selectNodeContents(pre)
      expect(range.toString() === text, path).toBe(true)
    }
  })

  it('shows the breadcrumb of a nested file and wraps lines when the stored preference says so', async () => {
    localStorage.setItem(WRAP_KEY, 'true')
    mount(fakeSession())
    await vi.waitFor(() => expect(q('[data-path="src"]')).not.toBeNull())
    click('[data-path="src"]')
    await open('src/util.ts')
    expect(q('.workbench-file-crumb')?.textContent).toBe('WorkLLM/src/util.ts')
    expect(q('[data-testid="file-preview"]')?.dataset.wrap).toBe('true')
  })

  it.each(['small', 'large'])('toggles wrapping for a %s source and remembers it', async (size) => {
    const text = size === 'large' ? `const x = '${'a'.repeat(399_980)}'\r\n\r\nend\r\n` : TEXT['main.ts']
    const header = document.createElement('div')
    header.id = 'files-test-header'
    document.body.append(header)
    try {
      mount(fakeSession({ read: () => ({ text, size: text?.length }) }), {}, header.id)
      await open('main.ts')
      const pre = q('[data-testid="file-preview"]') as HTMLElement
      expect(pre.dataset.wrap).toBeUndefined()
      expect(getComputedStyle(pre.querySelector('.workbench-code-text') as HTMLElement).whiteSpace).toBe(
        'pre',
      )
      flushSync(() => (header.querySelector('[data-testid="files-more"]') as HTMLElement).click())
      await vi.waitFor(() => expect(document.querySelector('[data-testid="files-wrap"]')).not.toBeNull())
      expect(document.querySelector('[data-testid="files-wrap"]')?.textContent).toBe('Wrap long lines')
      flushSync(() => (document.querySelector('[data-testid="files-wrap"]') as HTMLElement).click())
      await vi.waitFor(() => expect(q('[data-testid="file-preview"]')?.dataset.wrap).toBe('true'))
      expect(localStorage.getItem(WRAP_KEY)).toBe('true')
      expect(getComputedStyle(pre.querySelector('.workbench-code-text') as HTMLElement).whiteSpace).toBe(
        'pre-wrap',
      )
      expect(pre.textContent === text).toBe(true)
      if (size === 'large') expect(pre.querySelector('[data-line="4"]')).not.toBeNull()
    } finally {
      unmountRegion(host)
      header.remove()
    }
  })

  it('shows the change strip only for a changed file and its link opens the review', async () => {
    const remove = fileViewerActions.get('review')
      ? () => {}
      : fileViewerActions.register({ id: 'review', order: 10, component: ReviewFileAction })
    const openPanel = vi.fn()
    try {
      mount(fakeSession(), { openPanel })
      await vi.waitFor(() =>
        expect(q('[data-path="main.ts"] [data-testid="file-change-badge"]')).not.toBeNull(),
      )
      await open('story.md')
      expect(q('[data-testid="file-changed"]')).toBeNull()
      expect(q('[data-testid="file-review"]')).toBeNull()
      await open('main.ts')
      await vi.waitFor(() => expect(q('[data-testid="file-review"]')).not.toBeNull())
      expect(q('[data-testid="file-changed"]')?.textContent).toContain(
        'This session modified this file (+3 −1)',
      )
      click('[data-testid="file-review"]')
      expect(openPanel).toHaveBeenCalledWith('changed-files', {
        sessionId: 's',
        path: 'main.ts',
        revision: 'rev-main.ts',
      })
      await open('portal.html')
      await vi.waitFor(() =>
        expect(q('[data-testid="file-changed"]')?.textContent).toContain('This session created this file'),
      )
    } finally {
      remove()
    }
  })

  it('renders HTML in the sandboxed deliverable frame, Markdown and SVG through the document preview', async () => {
    mount(fakeSession())
    await open('portal.html')
    expect(q('[data-testid="file-view-mode"]')).not.toBeNull()
    expect(q('[data-testid="file-rendered"]')).toBeNull()
    click('[data-testid="file-view-preview"]')
    const frame = q('[data-testid="file-rendered"] iframe') as HTMLIFrameElement
    expect(frame.getAttribute('src')).toBe(HTML_PREVIEW_FRAME)
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    expect(q('[data-testid="file-preview"]')).toBeNull()
    click('[data-testid="file-view-source"]')
    expect(q('[data-testid="file-preview"]')?.textContent).toBe(TEXT['portal.html'])

    await open('story.md')
    expect(q('[data-testid="file-preview"]')).not.toBeNull()
    click('[data-testid="file-view-preview"]')
    await vi.waitFor(() =>
      expect(q('[data-testid="file-rendered"] [data-document-preview="markdown"]')?.textContent).toContain(
        'Story',
      ),
    )
    expect(q('[data-testid="file-rendered"] h1')).not.toBeNull()

    const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL }
    const revokeObjectURL = vi.fn()
    Object.assign(URL, { createObjectURL: () => 'blob:http://localhost/svg', revokeObjectURL })
    try {
      await open('scene.svg')
      click('[data-testid="file-view-preview"]')
      await vi.waitFor(() =>
        expect(
          q('[data-testid="file-rendered"] [data-document-preview="image"] img')?.getAttribute('src'),
        ).toBe('blob:http://localhost/svg'),
      )
      // Back to source: the object URL is released with the rendered view.
      click('[data-testid="file-view-source"]')
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:http://localhost/svg')
    } finally {
      Object.assign(URL, { createObjectURL: original.create, revokeObjectURL: original.revoke })
    }
  })

  it('keeps the binary and size notices and offers no rendering for images', async () => {
    mount(
      fakeSession({
        read: (path) =>
          path === 'logo.png'
            ? { binary: true, text: undefined }
            : path === 'story.md'
              ? { truncated: true, text: undefined, size: 2 * 1024 * 1024 }
              : {},
      }),
    )
    await open('logo.png')
    expect(host.textContent).toContain('This binary file cannot be previewed.')
    expect(q('[data-testid="file-view-mode"]')).toBeNull()
    expect(q('[data-testid="file-preview"]')).toBeNull()
    await open('story.md')
    await vi.waitFor(() => expect(host.textContent).toContain('exceeds the 1 MiB preview limit'))
    expect(q('[data-testid="file-view-mode"]')).toBeNull()
  })
})

describe('opening a file chip and naming a folder', () => {
  it('opens a requested file with its folders expanded, and a requested folder', async () => {
    const session = fakeSession()
    const view = pluginSession(session)
    mount(view, { selection: { path: 'src/util.ts', directory: false } })
    await vi.waitFor(() => expect(q('[data-path="src"]')?.getAttribute('aria-expanded')).toBe('true'))
    await vi.waitFor(() => expect(q('[data-path="src/util.ts"]')?.getAttribute('aria-pressed')).toBe('true'))
    await vi.waitFor(() => expect(vi.mocked(session.workspaceRead).mock.lastCall?.[0]).toBe('src/util.ts'))
    await act(async () => {
      mount(view, { selection: { path: 'src', directory: true } })
    })
    expect(vi.mocked(session.workspaceList).mock.calls.map(([path]) => path)).toEqual(['', 'src'])
    unmountRegion(host)
    // The file tab belongs to the session, so a fresh panel would restore it; start from an empty list.
    localStorage.clear()
    mount(view, { selection: { path: 'src', directory: true } })
    await vi.waitFor(() => expect(q('[data-path="src"]')?.getAttribute('aria-expanded')).toBe('true'))
    expect(q('[data-testid="files-choose"]')).toBeNull()
    // A folder mention opens the folder only; it neither previews nor creates a file tab.
    expect(q('.workbench-file-preview')).toBeNull()
    expect(qa('[data-testid="file-tab"]')).toHaveLength(0)
    expect(q('.workbench-files-body')?.children).toHaveLength(1)
  })

  it('names a folder from its row using the current mention callback', async () => {
    const context = mount(fakeSession())
    const { mention } = context.data
    const folderMention = () =>
      q('[data-path="src"]')
        ?.closest('li')
        ?.querySelector<HTMLElement>('[data-testid="workspace-folder-mention"]')
    await vi.waitFor(() =>
      expect(folderMention()?.getAttribute('aria-label')).toBe('Mention folder src in prompt'),
    )
    flushSync(() => folderMention()?.click())
    expect(mention).toHaveBeenCalledWith('src', true)
    mention.mockClear()

    const updatedMention = vi.fn()
    renderRegion(
      host,
      <FilesPanel context={{ ...context, data: { ...context.data, mention: updatedMention } }} />,
    )
    flushSync(() => folderMention()?.click())
    expect(updatedMention).toHaveBeenCalledWith('src', true)
    expect(mention).not.toHaveBeenCalled()
  })
})

describe('separate folder and file read results', () => {
  it('keeps a failed file read on screen when a folder listing succeeds afterwards, and retries only the file', async () => {
    const session = fakeSession()
    let fail = true
    const read = session.workspaceRead as unknown as ReturnType<typeof vi.fn>
    const original = read.getMockImplementation() as (path: string) => Promise<object>
    read.mockImplementation(async (path: string) => {
      if (path === 'main.ts' && fail) throw new Error('Permission denied for main.ts')
      return original(path)
    })
    mount(session)
    await vi.waitFor(() => expect(q('[data-path="main.ts"]')).not.toBeNull())
    click('[data-path="main.ts"]')
    await vi.waitFor(() =>
      expect(q('[data-testid="file-read-error"]')?.textContent).toContain('could not load'),
    )
    // The failure belongs to the file, so the panel-level (folder) error stays empty.
    expect(q('.workbench-files > .agnes-settings-state[data-tone="error"]')).toBeNull()
    // A folder listing that succeeds after the failed read must not clear the file's error.
    click('[data-path="src"]')
    await vi.waitFor(() => expect(q('[data-path="src/util.ts"]')).not.toBeNull())
    expect(q('[data-testid="file-read-error"]')?.textContent).toContain('could not load')
    expect(q('[data-testid="file-preview"]')).toBeNull()
    const lists = (session.workspaceList as unknown as ReturnType<typeof vi.fn>).mock.calls.length
    fail = false
    click('[data-testid="file-read-retry"]')
    await vi.waitFor(() => expect(q('[data-testid="file-preview"]')?.textContent).toContain('const a = 1'))
    expect(q('[data-testid="file-read-error"]')).toBeNull()
    // The retry rereads the file, not the folders.
    expect((session.workspaceList as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(lists)
  })

  const folderError = '.workbench-files > .agnes-settings-state[data-tone="error"]'
  const row = (path: string) => `[data-testid="workspace-file"][data-path="${path}"]`
  const toggle = (path: string) => act(async () => click(row(path)))
  const directories = (...names: string[]): Entry[] => names.map((name) => ({ name, kind: 'directory' }))
  const file: Entry = { name: 'main.ts', kind: 'file', git: 'modified' }

  it('lists only new paths and drops collapsed listings, even for prototype names', async () => {
    const names = ['__proto__', 'constructor', 'toString', ...Array.from({ length: 16 }, (_, i) => `d${i}`)]
    const entries = Object.fromEntries(names.map((name) => [name, [file]]))
    const session = fakeSession({ entries: { '': directories(...names), ...entries } })
    const list = vi.mocked(session.workspaceList)
    await act(async () => {
      mount(pluginSession(session))
    })
    expect(list.mock.calls.map(([path]) => path)).toEqual([''])
    for (const path of names) await toggle(path)
    await toggle('d0/main.ts')
    expect(list.mock.calls.map(([path]) => path)).toEqual(['', ...names])
    list.mockClear()
    await toggle('__proto__')
    type('[data-testid="files-filter"]', 'main')
    expect(q(row('__proto__'))).toBeNull()
    expect(q(row('constructor/main.ts'))).not.toBeNull()
    type('[data-testid="files-filter"]', '')
    for (const path of names.slice(1)) await toggle(path)
    expect(list).not.toHaveBeenCalled()
    await toggle('__proto__')
    expect(list.mock.calls.map(([path]) => path)).toEqual(['__proto__'])
    expect(q(row('__proto__/main.ts'))).not.toBeNull()
  })

  function holdLists(session: Session) {
    type Names = string | string[]
    const requests: { path: string; signal?: AbortSignal; resolve?: (names?: Names) => void }[] = []
    let peak = 0
    vi.mocked(session.workspaceList).mockImplementation(async (path = '', { signal } = {}) => {
      const names = await new Promise<Names | undefined>((resolve) => {
        requests.push({ path, ...(signal ? { signal } : {}), resolve })
        peak = Math.max(peak, requests.filter((r) => r.resolve).length)
      })
      if (!names) throw new Error('Access denied')
      return {
        path,
        entries: directories(...(Array.isArray(names) ? names : [names])),
        truncated: false,
        gitStatus: 'available',
        revision: 'r',
        observedAt: '2026-10-14T00:00:00Z',
      }
    })
    const finish = (path: string, names?: Names, occurrence?: number) =>
      act(async () => {
        const matches = requests.filter((r) => r.path === path)
        const request = occurrence ? matches[occurrence - 1] : matches.find((r) => r.resolve)
        if (!request?.resolve)
          throw new Error(`No pending listing for ${path || '/'} #${occurrence ?? 'next'}`)
        request.resolve(names)
        delete request.resolve
      })
    return { requests, paths: () => requests.map((r) => r.path), finish, peak: () => peak }
  }

  const showTree = (session: Session, upto = 1, path = '/w', folder?: string) =>
    act(async () => {
      const view = pluginSession(session)
      const data = { session: view, workspace: { path }, timeline: { upto } }
      const selection = folder ? { path: folder, directory: true } : undefined
      mount(view, { data, selection }, host.id)
    })

  it('prunes queued deep links and ignores late results after reopening', async () => {
    const session = fakeSession()
    const { requests, paths, finish, peak } = holdLists(session)
    await showTree(session)
    await finish('', ['a', 'b'])
    await toggle('a')
    await toggle('b')
    await showTree(session, 1, '/w', 'a/b/c/d/e/f')
    const started = paths()
    expect(new Set(started).size).toBe(5)
    await toggle('a')
    expect(requests.slice(1).map(({ signal }) => signal?.aborted)).toEqual([true, false, true, true])
    await toggle('a')
    for (const path of started.filter((p) => p.startsWith('a/'))) await finish(path)
    await finish('a', 'new', 2)
    expect(q(row('a/new'))).not.toBeNull()
    await finish('a', 'old')
    expect(q(row('a/new'))).not.toBeNull()
    await finish('b', 'neighbour')
    expect(q(row('b/neighbour'))).not.toBeNull()
    expect(q(folderError)).toBeNull()
    expect(paths().sort()).toEqual([...started, 'a'].sort())
    expect(peak()).toBe(4)
  })

  it('shares four slots against a delayed legacy endpoint across refreshes and unmount', async () => {
    host.id = 'files-header'
    const requests: { path: string; reply?: (...names: string[]) => void }[] = []
    const paths = () => requests.map(({ path }) => path)
    const finish = (path: string, ...names: string[]) =>
      act(async () => {
        const request = requests.find((request) => request.path === path && request.reply)
        if (!request?.reply) throw new Error(`No pending listing for ${path}`)
        request.reply(...names)
        delete request.reply
      })
    let peak = 0
    const cancellation = vi.fn()
    const socketFactory = (): WebSocketLike => {
      let onMessage: Parameters<WebSocketLike['addEventListener']>[1] | undefined
      const socket = {
        readyState: 1,
        bufferedAmount: 0,
        close() {
          socket.readyState = 3
        },
        addEventListener(type, handler) {
          if (type === 'message') onMessage = handler
        },
        removeEventListener(type, handler) {
          if (type === 'message' && onMessage === handler) onMessage = undefined
        },
        send(data) {
          const request = parseMessage(data)
          if (!('method' in request)) return
          if (request.method === '_agnes/v1/session.read.cancel') cancellation(request)
          if (!('id' in request)) return
          const reply = (result: unknown) =>
            queueMicrotask(() =>
              onMessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) }),
            )
          if (request.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {} })
          if (request.method === '_agnes/v1/session.workspace.changes') reply({ files: [] })
          if (request.method !== '_agnes/v1/session.workspace.list') return
          const { params } = request
          const path =
            params && typeof params === 'object' && 'path' in params && typeof params.path === 'string'
              ? params.path
              : ''
          requests.push({
            path,
            reply: (...names) =>
              reply({
                path,
                entries: directories(...names),
                truncated: false,
                gitStatus: 'available',
                revision: 'r',
                observedAt: '2026-10-14T00:00:00Z',
              }),
          })
          peak = Math.max(peak, requests.filter((request) => request.reply).length)
        },
      } satisfies WebSocketLike
      return socket
    }
    const url = 'ws://synthetic.invalid'
    const client = createClient({
      transport: { kind: 'ws', url },
      transportFactories: { ws: () => wsTransport({ url, socketFactory }) },
      journal: memoryJournal(),
    })
    const session = new Session(client, 's', '/w')
    const batch = ['', 'a', 'a/b', 'a/b/c', 'a/b/c/d']
    const refresh = '[aria-label="Refresh workspace files"]'
    try {
      await showTree(session, 1, '/w', 'a/b/c/d')
      const initial = paths()
      expect(initial).toHaveLength(4)
      await act(async () => click(refresh))
      expect(paths()).toEqual(initial)
      for (const path of initial) await finish(path, 'old')
      const manual = paths().slice(initial.length)
      expect(new Set(manual).size).toBe(4)
      const before = paths().length
      await showTree(session, 2)
      for (const path of manual) await finish(path, 'stale')
      const child = paths()
        .slice(before)
        .find((path) => path.includes('/'))
      if (!child) throw new Error('No child listing started')
      await finish(child, 'c')
      expect(paths().slice(before).sort()).toEqual(batch)
      await finish('a', 'b', 'new')
      await finish('', 'a')
      expect(q(row('a/new'))).not.toBeNull()
      expect(q(refresh)?.getAttribute('aria-busy')).toBe('true')
      await finish('a/b/c', 'd')
      await finish('a/b/c/d', 'sub')
      expect(q(refresh)?.getAttribute('aria-busy')).toBe('false')
      const completed = paths().length
      await act(async () => click(refresh))
      const started = paths()
      unmountRegion(host)
      expect(paths()).toEqual(started)
      await showTree(session, 3)
      expect(paths()).toEqual(started)
      for (const path of started.slice(completed)) await finish(path, 'ignored')
      expect(paths()).toEqual([...started, ''])
      await finish('', 'remounted')
      expect(q(row('remounted'))).not.toBeNull()
      expect(q(row('ignored'))).toBeNull()
      expect(peak).toBe(4)
      expect(requests.filter(({ reply }) => reply)).toHaveLength(0)
      expect(cancellation).not.toHaveBeenCalled()
    } finally {
      await client.close()
    }
  })

  it('hides old listings and marks on same-id replacement and workspace moves', async () => {
    const first = fakeSession({ truncated: true })
    const next = fakeSession({ changes: false })
    const badge = '[data-testid="file-change-badge"]'
    await showTree(first)
    expect(q(badge)).not.toBeNull()
    vi.mocked(first.workspaceChanges).mockRejectedValueOnce(new Error('Changes unavailable'))
    await showTree(first, 1, '/restricted')
    expect(q(row('main.ts'))).not.toBeNull()
    expect(q(badge)).toBeNull()
    await showTree(first, 1, '/another')
    expect(first.workspaceChanges).toHaveBeenCalledTimes(3)
    expect(q(badge)).not.toBeNull()
    const old = holdLists(first)
    await showTree(first, 2, '/another')
    const current = holdLists(next)
    await showTree(next, 2, '/another')
    expect(old.requests[0]?.signal?.aborted).toBe(true)
    expect(q(row('main.ts'))).toBeNull()
    expect(q('[data-testid="files-truncated"]')).toBeNull()
    await current.finish('', 'new')
    await old.finish('', 'old')
    expect(q(row('new'))).not.toBeNull()
    await showTree(next, 2, '/other')
    expect(q(row('new'))).toBeNull()
    await current.finish('', undefined, 2)
    expect(q(folderError)).not.toBeNull()
    await act(async () => click(`${folderError} button`))
    await current.finish('', 'restored', 3)
    expect(q(row('restored'))).not.toBeNull()
    expect(q(folderError)).toBeNull()
    await showTree(next, 3, '/other')
    unmountRegion(host)
    expect(current.requests.at(-1)?.signal?.aborted).toBe(true)
    await current.finish('', 'late')
  })

  it('cancels obsolete marks across same-id replacement, refresh, hiding and reopening', async () => {
    const a = fakeSession()
    const b = fakeSession()
    const requests: { signal?: AbortSignal; finish: (kind?: string) => void }[] = []
    for (const session of [a, b]) {
      session.workspaceChangeSummary = vi.fn<Session['workspaceChangeSummary']>((mode, options) => {
        if (mode !== 'marks') throw new Error(`Unexpected summary mode ${mode}`)
        return new Promise<SessionWorkspaceChangeSummaryResult>((resolve, reject) => {
          requests.push({
            ...(options?.signal ? { signal: options.signal } : {}),
            finish: (kind) =>
              kind === 'added' || kind === 'modified'
                ? resolve({
                    mode,
                    count: 1,
                    truncated: false,
                    unrecorded: true,
                    files: [{ path: 'main.ts', kind, added: 0, removed: 0 }],
                  })
                : reject(new Error('Access denied')),
          })
        })
      })
    }
    host.id = 'files-header'
    const render = (session: Session, path = '/w', panelVisible = true, upto = 1) =>
      act(async () => {
        const view = pluginSession(session)
        mount(
          view,
          { data: { session: view, workspace: { path }, panelVisible, timeline: { upto } } },
          host.id,
        )
      })
    const finish = (index: number, kind?: string) => act(async () => requests[index]?.finish(kind))
    const badge = () => q('[data-testid="file-change-badge"]')?.textContent
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    const showPage = (visible: boolean) =>
      act(async () => {
        visibility.mockReturnValue(visible ? 'visible' : 'hidden')
        document.dispatchEvent(new Event('visibilitychange'))
      })

    await render(a)
    await render(b)
    await render(a)
    expect(requests.map(({ signal }) => signal?.aborted)).toEqual([true, true, false])
    await finish(2, 'added')
    await finish(1, 'modified')
    await finish(0, 'modified')
    expect(badge()).toContain('A')
    expect(a.workspaceChanges).not.toHaveBeenCalled()
    expect(b.workspaceChanges).not.toHaveBeenCalled()
    await render(a, '/moved')
    expect(badge()).toBeUndefined()
    const refresh = () => act(async () => click('button[aria-label="Refresh workspace files"]'))
    await refresh()
    expect(requests[3]?.signal?.aborted).toBe(true)
    await render(a, '/moved', false)
    expect(requests[4]?.signal?.aborted).toBe(true)
    await showPage(false)
    await render(a, '/moved', true, 2)
    expect(requests).toHaveLength(5)
    await showPage(true)
    await finish(5, 'modified')
    await finish(4, 'added')
    expect(badge()).toContain('M')
    await refresh()
    await finish(6)
    expect(badge()).toBeUndefined()
    await refresh()
    await finish(7, 'added')
    expect(badge()).toContain('A')
    await render(a, '/moved', true, 3)
    unmountRegion(host)
    expect(requests[8]?.signal?.aborted).toBe(true)
    await finish(8, 'modified')
  })

  it('keeps a failed folder separate from successful files and siblings, and retries the branch', async () => {
    const session = fakeSession({
      truncated: true,
      entries: { '': [...directories('src', 'test'), file], src: [file], test: [file] },
    })
    const list = vi.mocked(session.workspaceList)
    const original = list.getMockImplementation()
    if (!original) throw new Error('Missing listing')
    await showTree(session)
    await toggle('src')
    await toggle('test')
    expect(q(row('src/main.ts'))).not.toBeNull()
    list.mockImplementation(async (path) => {
      if (path === 'src') throw new Error('Folder src is unavailable')
      return original(path)
    })
    await showTree(session, 2)
    expect(q(row('src/main.ts'))).toBeNull()
    expect(q(row('test/main.ts'))).not.toBeNull()
    await open('main.ts')
    expect(q('[data-testid="file-preview"]')?.textContent).toContain('const a = 1')
    expect(q(folderError)).not.toBeNull()
    expect(q('[data-testid="file-read-error"]')).toBeNull()
    vi.mocked(session.workspaceRead).mockRejectedValueOnce(new Error('File unavailable'))
    await toggle('test/main.ts')
    list.mockClear().mockImplementation(original)
    await act(async () => click(`${folderError} button`))
    expect(list.mock.calls.map(([path]) => path)).toEqual(['src'])
    expect(q(row('src/main.ts'))).not.toBeNull()
    expect(q(folderError)).toBeNull()
    expect(q('[data-testid="file-read-error"]')).not.toBeNull()
    list.mockImplementation(async (path) => {
      if (!path) throw new Error('Root access revoked')
      return original(path)
    })
    await showTree(session, 3)
    expect(q(folderError)).not.toBeNull()
    expect(
      q('[data-testid="workspace-file"], .workbench-git-mark, [data-testid="files-truncated"]'),
    ).toBeNull()
  })

  it('says a file is being read instead of showing a blank preview', async () => {
    const session = fakeSession()
    const read = session.workspaceRead as unknown as ReturnType<typeof vi.fn>
    read.mockImplementation(() => new Promise(() => {}))
    mount(session)
    await vi.waitFor(() => expect(q('[data-path="main.ts"]')).not.toBeNull())
    click('[data-path="main.ts"]')
    expect(q('[data-testid="file-read-loading"]')?.textContent).toContain('Reading this file')
  })

  it('cancels pending directory and file reads when covered and restarts only those reads', async () => {
    const session = fakeSession()
    const context = mount(session)
    const list = vi.mocked(session.workspaceList)
    const read = vi.mocked(session.workspaceRead)
    const abortRead = (_path?: string, { signal }: { signal?: AbortSignal } = {}) =>
      new Promise<never>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    await vi.waitFor(() => expect(q(row('main.ts'))).not.toBeNull())
    list.mockImplementationOnce(abortRead)
    read.mockImplementationOnce(abortRead)
    await toggle('src')
    await toggle('main.ts')
    const folder = list.mock.lastCall?.[1]?.signal
    const preview = read.mock.lastCall?.[1]?.signal
    const show = (panelVisible: boolean) =>
      act(async () =>
        renderRegion(host, <FilesPanel context={{ ...context, data: { ...context.data, panelVisible } }} />),
      )

    await show(false)
    expect(folder?.aborted).toBe(true)
    expect(preview?.aborted).toBe(true)
    expect(list.mock.calls.map(([path]) => path)).toEqual(['', 'src'])
    expect(read).toHaveBeenCalledTimes(1)
    expect(q(folderError)).toBeNull()
    expect(q('[data-testid="file-read-error"]')).toBeNull()

    await show(true)
    expect(list.mock.calls.map(([path]) => path)).toEqual(['', 'src', 'src'])
    expect(q(row('src/util.ts'))).not.toBeNull()
    expect(q('[data-testid="file-preview"]')?.textContent).toContain('const a = 1')
    await show(false)
    await show(true)
    expect(list).toHaveBeenCalledTimes(3)
    expect(read).toHaveBeenCalledTimes(2)
  })
})

it.each(['source', 'preview'] as const)(
  'preserves %s content during an unchanged ledger refresh',
  async (mode) => {
    const session = fakeSession()
    const context = mount(session, { data: { session, timeline: { upto: 1 }, mention: vi.fn() } })
    await open('portal.html')
    if (mode === 'preview') click('[data-testid="file-view-preview"]')
    const selector = mode === 'preview' ? 'iframe' : '[data-testid="file-preview"]'
    await vi.waitFor(() => expect(q(selector)).not.toBeNull())
    const previous = q(selector)
    if (!previous) throw new Error('Missing file preview')
    let finish!: (value: unknown) => void
    vi.mocked(session.workspaceRead).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve as typeof finish
        }),
    )
    await act(async () =>
      renderRegion(
        host,
        <FilesPanel context={{ ...context, data: { session, timeline: { upto: 2 }, mention: vi.fn() } }} />,
      ),
    )
    expect(finish).toBeTypeOf('function')
    const remainedWhileReading = previous.isConnected
    await act(async () =>
      finish({
        path: 'portal.html',
        revision: 'rev-portal.html',
        observedAt: '2026-10-14T09:05:00Z',
        size: 2048,
        binary: false,
        truncated: false,
        text: TEXT['portal.html'],
      }),
    )
    await vi.waitFor(() => expect(q(selector)).not.toBeNull())
    expect({ remainedWhileReading, sameNodeAfterRead: q(selector) === previous }).toEqual({
      remainedWhileReading: true,
      sameNodeAfterRead: true,
    })
    vi.mocked(session.workspaceRead).mockResolvedValueOnce({
      path: 'portal.html',
      revision: 'changed',
      observedAt: '2026-10-18T00:00:00Z',
      size: 20,
      binary: false,
      truncated: false,
      text: '<h1>Changed</h1>',
    })
    await act(async () =>
      renderRegion(
        host,
        <FilesPanel context={{ ...context, data: { session, timeline: { upto: 3 }, mention: vi.fn() } }} />,
      ),
    )
    expect(q('[data-testid="file-meta"] time')?.title).toBe('changed')
    if (mode === 'preview') expect(q('iframe')).not.toBe(previous)
    else expect(q(selector)?.textContent).toContain('Changed')
  },
)

describe('conditional file previews', () => {
  const readMethod = '_agnes/v1/session.workspace.read'
  const conditionalMethod = '_agnes/v1/session.workspace.readIfChanged'
  const cancelMethod = '_agnes/v1/session.read.cancel'
  const path = 'story.md'
  const revision = 'a'.repeat(64)
  const fileInfo = {
    path,
    revision,
    observedAt: '2026-10-14T09:05:00Z',
    size: 0,
    binary: false,
    truncated: false,
  }
  const file: SessionWorkspaceReadResult = { ...fileInfo, text: '' }
  const unchanged = { unchanged: true, path, revision }
  const meta = () => q('[data-testid="file-meta"] time')
  const preview = () => q('[data-testid="file-preview"]')

  async function setup({
    conditional = true,
    cancellable = true,
    changeSummary = false,
    onAttach = false,
  } = {}) {
    const full = vi.fn<
      (_params: unknown) => SessionWorkspaceReadResult | Promise<SessionWorkspaceReadResult>
    >(() => file)
    const verify = vi.fn<(_params: unknown) => unknown>(() => unchanged)
    const cancel = vi.fn((_params: unknown) => ({}))
    let disconnect = () => {}
    const initialize = vi.fn(() => ({
      protocolVersion: 1,
      agentCapabilities: {
        _meta: {
          [META_KEY]: onAttach
            ? { workspaceReadOnAttach: true }
            : {
                workspaceReadIfChanged: conditional,
                workspaceChangeSummary: changeSummary,
                sessionReadCancellation: cancellable
                  ? ['session.workspace.read', 'session.workspace.changes']
                  : [],
              },
        },
      },
    }))
    const load = vi.fn<() => unknown>(() => ({}))
    const attach = vi.fn<(_params: unknown) => unknown>((params) => ({
      generation: 1,
      lastSeq: 0,
      resolvedProfileHash: null,
      ...((params as { workspaceReadOnAttach?: true }).workspaceReadOnAttach && {
        workspaceReadOnAttach: {
          ...(conditional && { workspaceReadIfChanged: true }),
          ...(changeSummary && { workspaceChangeSummary: true }),
        },
      }),
    }))
    const prompt = vi.fn<() => unknown>(() => ({ stopReason: 'end_turn' }))
    const handlers = new Map<string, (params: unknown) => unknown>([
      ['initialize', initialize],
      ['session/new', () => ({ sessionId: 's' })],
      ['session/load', load],
      ['session/prompt', prompt],
      ['_agnes/v1/session.attach', attach],
      ['_agnes/v1/session.detach', () => ({})],
      [readMethod, full],
      [conditionalMethod, verify],
      [cancelMethod, cancel],
      ['_agnes/v1/session.resumePermission', () => ({ receipt: '00000000-0000-4000-8000-000000000000' })],
    ])
    const client = createClient({
      journal: memoryJournal(),
      reconnect: { baseMs: 1, maxMs: 1, jitter: 0 },
      transport: {
        kind: 'inproc',
        endpoint: {
          async handle(request) {
            if (!('method' in request) || !('id' in request)) return
            const { id, method, params } = request
            try {
              const handler = handlers.get(method)
              if (!handler) throw rpcError('METHOD_NOT_FOUND')
              const result = await handler(params)
              return { jsonrpc: '2.0', id, result }
            } catch (error) {
              return { jsonrpc: '2.0', id, error: error as ReturnType<typeof rpcError> }
            }
          },
          notifications: {
            async *[Symbol.asyncIterator]() {
              await new Promise<void>((resolve) => {
                disconnect = resolve
              })
              yield* []
            },
          },
          async close() {
            disconnect()
          },
        },
      },
    })
    const folderSession = fakeSession()
    function makeSession(session = new Session(client, 's', '/w')) {
      vi.spyOn(session, 'workspaceList').mockImplementation(folderSession.workspaceList)
      if (!changeSummary)
        vi.spyOn(session, 'workspaceChanges').mockImplementation(folderSession.workspaceChanges)
      const read = vi.spyOn(session, 'workspaceRead')
      const readIfChanged = vi.spyOn(session, 'workspaceReadIfChanged')
      return { session, read, readIfChanged }
    }
    const session = await client.session.new({ cwd: '/w' })
    await session.attach()
    return {
      client,
      full,
      verify,
      cancel,
      initialize,
      load,
      attach,
      prompt,
      drop: () => disconnect(),
      handlers,
      makeSession,
      ...makeSession(session),
    }
  }

  function show(session: Session, headerId = '') {
    const context = mount(session, {}, headerId)
    return (upto: number, next = session, root = '/w') =>
      act(async () =>
        renderRegion(
          host,
          <FilesPanel
            headerId={headerId}
            context={{
              ...context,
              data: {
                ...context.data,
                session: next,
                timeline: { upto },
                workspace: { name: 'Work', path: root },
              },
            }}
          />,
        ),
      )
  }

  async function select(filePath = path) {
    await vi.waitFor(() => expect(q(`[data-path="${filePath}"]`)).not.toBeNull())
    await act(async () => click(`[data-path="${filePath}"]`))
  }

  it('renders file marks from the first attach grant', async () => {
    const { client, session, handlers } = await setup({ onAttach: true, changeSummary: true })
    const marks = vi.fn(() => ({
      mode: 'marks',
      count: 1,
      truncated: false,
      unrecorded: false,
      files: [{ path, kind: 'modified' }],
    }))
    handlers.set('_agnes/v1/session.workspace.changeSummary', marks)
    try {
      await show(workbenchSessionView(session))(1)
      expect(q('[data-testid="file-change-badge"]')?.textContent).toContain('M')
      expect(marks).toHaveBeenCalledExactlyOnceWith({ sessionId: 's', mode: 'marks' })
    } finally {
      await client.close()
    }
  })

  it('uses SDK flights for count, marks and unfiltered detail across Web panel transitions', async () => {
    const { client, session, handlers, cancel, drop, initialize, makeSession } = await setup({
      changeSummary: true,
    })
    const summaryMethod = '_agnes/v1/session.workspace.changeSummary'
    const changesMethod = '_agnes/v1/session.workspace.changes'
    const marks = {
      mode: 'marks',
      count: 1,
      truncated: true,
      unrecorded: true,
      files: [{ path, kind: 'modified' }],
    }
    const pending = deferred<unknown>()
    const summary = vi.fn((params: unknown): unknown =>
      (params as { mode: string }).mode === 'count'
        ? { mode: 'count', count: 1, truncated: true, unrecorded: true }
        : marks,
    )
    const empty = {
      scope: 'session',
      files: [],
      revision,
      observedAt: file.observedAt,
      fromSeq: 1,
      toSeq: 1,
      turn: null,
      truncated: false,
      unrecorded: true,
    }
    const fullPending = deferred<unknown>()
    const detail = vi.fn((_params: unknown) => fullPending.promise)
    handlers.set(summaryMethod, summary)
    handlers.set(changesMethod, detail)
    const view = workbenchSessionView(session)
    const t = createCatalogTranslator(workbenchLocaleCatalog, 'en')
    let active = view
    const context = (upto: number) => ({ t, data: { session: active, timeline: { upto } } })
    const badge = (upto: number) => changesCount.read(context(upto))
    const render = (upto: number, panel?: 'files' | 'changes') =>
      act(async () => {
        badge(upto)
        renderRegion(
          host,
          panel === 'files' ? (
            <FilesPanel context={context(upto)} />
          ) : panel === 'changes' ? (
            <ChangesPanel context={context(upto)} />
          ) : null,
        )
      })
    const stop = changesCount.subscribe(() => {})
    try {
      await render(1)
      await vi.waitFor(() => expect(badge(1)).toBe(1))
      expect(summary.mock.calls).toEqual([[{ sessionId: 's', mode: 'count' }]])
      expect(detail).not.toHaveBeenCalled()

      await render(1, 'files')
      expect(q('[data-testid="file-change-badge"]')?.textContent).toContain('M')
      expect(summary.mock.calls.at(-1)).toEqual([{ sessionId: 's', mode: 'marks' }])

      summary.mockReturnValueOnce(pending.promise)
      await render(2, 'files')
      expect(summary.mock.calls.map(([params]) => params)).toEqual([
        { sessionId: 's', mode: 'count' },
        { sessionId: 's', mode: 'marks' },
        { sessionId: 's', mode: 'marks' },
      ])
      await render(2)
      expect(cancel).not.toHaveBeenCalled() // The badge still consumes the marks flight.
      session.onNotification('session/update', { sessionId: session.id })
      await render(3, 'changes')
      expect(detail).toHaveBeenCalledExactlyOnceWith({ sessionId: 's', scope: 'session' })
      expect(summary).toHaveBeenCalledTimes(3)
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1))
      await act(async () => pending.resolve(marks))
      await act(async () => fullPending.resolve(empty))
      expect(badge(3)).toBe(0)
      expect(q('[data-testid=changes-summary]')?.textContent).toContain('0')

      await render(3)
      await act(async () => {
        drop()
        await vi.waitFor(() => expect(initialize).toHaveBeenCalledTimes(2))
        await vi.waitFor(() => expect(session.client.connectionState).toBe('connected'))
      })
      await vi.waitFor(() => expect(badge(3)).toBe(1))
      expect(summary.mock.calls.at(-1)).toEqual([{ sessionId: 's', mode: 'count' }])
      expect(summary).toHaveBeenCalledTimes(4)

      summary.mockImplementationOnce(() => {
        throw rpcError('CAPABILITY_DENIED')
      })
      await render(4)
      await vi.waitFor(() => expect(badge(4)).toBeUndefined())
      summary.mockReturnValueOnce(marks)
      await render(5)
      expect(badge(5)).toBeUndefined()
      expect(summary).toHaveBeenCalledTimes(6)
      expect(detail).toHaveBeenCalledTimes(1)

      active = workbenchSessionView(makeSession().session)
      expect(active.attached).toBe(false)
      await render(5, 'files')
      expect(summary.mock.calls.slice(6)).toEqual(
        expect.arrayContaining([[{ sessionId: 's', mode: 'count' }], [{ sessionId: 's', mode: 'marks' }]]),
      )
      expect(summary).toHaveBeenCalledTimes(8)

      active = view
      await render(5)
      await vi.waitFor(() => expect(badge(5)).toBe(1))
      initialize.mockImplementationOnce(() => ({
        protocolVersion: 1,
        agentCapabilities: {
          _meta: {
            [META_KEY]: {
              workspaceReadIfChanged: false,
              workspaceChangeSummary: false,
              sessionReadCancellation: [],
            },
          },
        },
      }))
      await act(async () => {
        drop()
        await vi.waitFor(() => expect(initialize).toHaveBeenCalledTimes(3))
      })
      await vi.waitFor(() => expect(badge(5)).toBe(0))
      expect(detail).toHaveBeenCalledTimes(2)
      expect(summary).toHaveBeenCalledTimes(9)
    } finally {
      pending.resolve(marks)
      fullPending.resolve(empty)
      stop()
      await act(async () => unmountRegion(host))
      await client.close()
    }
  })

  it('keeps the badge in sync with fresh unfiltered detail at the same ledger cut', async () => {
    const { client, session, handlers } = await setup({ changeSummary: true })
    const view = workbenchSessionView(session)
    const empty: SessionWorkspaceChangesResult = {
      scope: 'session',
      files: [],
      revision,
      observedAt: file.observedAt,
      fromSeq: 1,
      toSeq: 3,
      turn: 1,
      truncated: false,
      unrecorded: false,
    }
    const restored: SessionWorkspaceChangesResult = {
      ...empty,
      files: [
        {
          path,
          kind: 'modified',
          basis: 'session',
          diffStatus: 'available',
          freshness: 'current',
          afterRevision: revision,
          currentRevision: revision,
          effects: [
            {
              callSeq: 1,
              receiptSeq: 2,
              resultSeq: 3,
              toolUseId: 'write-1',
              tool: 'write',
              turn: 1,
              observedAt: file.observedAt,
              decisionId: 'allow-write',
              enforcement: 'full',
            },
          ],
        },
      ],
    }
    const count = { mode: 'count', count: 1, truncated: false, unrecorded: false }
    const summary = vi.fn<() => unknown>(() => count)
    const detail = vi.fn<() => unknown>(() => restored)
    handlers.set('_agnes/v1/session.workspace.changeSummary', summary)
    handlers.set('_agnes/v1/session.workspace.changes', detail)
    const t = createCatalogTranslator(workbenchLocaleCatalog, 'en')
    const context = (upto: number, root = '/w') => ({
      t,
      data: { session: view, timeline: { upto }, workspace: { name: 'Work', path: root } },
    })
    const badge = (upto = 3) => changesCount.read(context(upto))
    const render = (
      upto: number,
      root?: string,
      selection?: { sessionId: string; path: string; revision: string },
    ) => act(async () => renderRegion(host, <ChangesPanel context={{ ...context(upto, root), selection }} />))
    const refresh = () => act(async () => click('[data-testid=changes-refresh]'))
    const newer = deferred<SessionWorkspaceChangesResult>()
    const older = deferred<typeof count>()
    const canceled = deferred<SessionWorkspaceChangesResult>()
    const stop = changesCount.subscribe(() => {})
    try {
      badge()
      await vi.waitFor(() => expect(badge()).toBe(1))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await render(3)
      expect(q('[data-testid=changed-file]')).not.toBeNull()

      detail.mockReturnValueOnce(empty)
      await refresh()
      expect(q('[data-testid=changed-file]')).toBeNull()
      expect(badge()).toBe(0)
      expect(summary).toHaveBeenCalledTimes(1)
      expect(detail).toHaveBeenCalledTimes(2)

      await act(async () => vi.advanceTimersByTimeAsync(3000))
      expect(badge()).toBe(1)

      const changedFile = restored.files[0]
      if (!changedFile) throw new Error('Missing change fixture')
      detail.mockReturnValueOnce({ ...empty, selected: { ...changedFile, beforeRevision: revision } })
      await refresh()
      expect(badge()).toBe(1)
      detail.mockReturnValueOnce({ ...empty, scope: 'turn' })
      await refresh()
      expect(badge()).toBe(1)
      detail.mockReturnValueOnce(empty)
      await act(async () => click('[data-testid=changes-scope-turn]'))
      expect(badge()).toBe(1)
      await act(async () => click('[data-testid=changes-scope-session]'))
      detail.mockImplementationOnce(() => {
        throw new Error('Read interrupted')
      })
      await refresh()
      expect(badge()).toBe(1)
      detail.mockImplementationOnce(() => {
        throw rpcError('CAPABILITY_DENIED')
      })
      await refresh()
      expect(badge()).toBeUndefined()
      await refresh()
      expect(badge()).toBe(1)

      detail.mockReturnValueOnce(empty)
      await render(3, '/w', { sessionId: view.id, path, revision })
      expect(q('[data-testid=changed-file]')).toBeNull()
      expect(badge()).toBe(1)
      await render(3)

      detail.mockReturnValueOnce(empty)
      await render(3, '/other')
      expect(q('[data-testid=changed-file]')).toBeNull()
      expect(badge()).toBe(1)

      summary.mockReturnValueOnce(older.promise)
      badge(4)
      await vi.waitFor(() => expect(summary).toHaveBeenCalledTimes(2))
      detail.mockReturnValueOnce(newer.promise)
      await render(4)
      await act(async () => newer.resolve(empty))
      expect(badge(4)).toBe(0)
      await act(async () => older.resolve(count))
      expect(badge(4)).toBe(0)
      expect(summary).toHaveBeenCalledTimes(2)

      detail.mockReturnValueOnce(canceled.promise)
      await refresh()
      detail.mockReturnValueOnce(empty)
      await refresh()
      await act(async () => canceled.resolve(restored))
      expect(q('[data-testid=changed-file]')).toBeNull()
      expect(badge(4)).toBe(0)
    } finally {
      older.resolve(count)
      newer.resolve(empty)
      canceled.resolve(restored)
      stop()
      await act(async () => unmountRegion(host))
      vi.useRealTimers()
      await client.close()
    }
  })

  it.each([false, true])('revalidates empty and equal-length edits (on attach=%s)', async (onAttach) => {
    const { client, session, full, verify, initialize } = await setup({ onAttach })
    const headerId = 'conditional-preview-header'
    host.id = headerId
    try {
      const update = show(session, headerId)
      await select()
      const original = preview()
      expect(original?.textContent).toBe('')
      await act(async () => click('[aria-label="Refresh workspace files"]'))
      expect(verify).toHaveBeenLastCalledWith({ sessionId: 's', path, revision })
      expect(full).toHaveBeenCalledTimes(1)
      expect(preview()).toBe(original)

      const before = { ...file, text: 'one', size: 3, revision: 'b'.repeat(64) }
      const after = { ...before, text: 'two', revision: 'c'.repeat(64), observedAt: '2026-10-14T09:06:00Z' }
      verify.mockReturnValueOnce({ unchanged: false, file: before })
      await update(1)
      expect(preview()?.textContent).toBe('one')
      verify.mockReturnValueOnce({ unchanged: false, file: after })
      await update(2)
      expect(verify).toHaveBeenLastCalledWith({ sessionId: 's', path, revision: before.revision })
      expect(preview()?.textContent).toBe('two')
      expect(meta()?.getAttribute('datetime')).toBe(after.observedAt)
      expect(initialize).toHaveBeenCalledTimes(1)
    } finally {
      await client.close()
    }
  })

  it('uses the SDK legacy full result and waits for a dispatched read to drain after tab change', async () => {
    const { client, session, full, verify, readIfChanged, cancel } = await setup({
      conditional: false,
      cancellable: false,
    })
    try {
      const update = show(session)
      await select()
      let release!: () => void
      const response = new Promise<void>((resolve) => {
        release = resolve
      })
      await full.withImplementation(
        (params) =>
          (params as { path: string }).path === path
            ? response.then(() => file)
            : {
                ...file,
                path: 'main.ts',
                text: 'Other',
                size: 5,
              },
        async () => {
          await update(1)
          const [, , options] = readIfChanged.mock.lastCall ?? []
          const request = readIfChanged.mock.results[0]?.value
          expect(options?.signal?.aborted).toBe(false)
          expect(verify).not.toHaveBeenCalled()
          const settled = vi.fn()
          void request?.then(settled)
          await select('main.ts')
          expect(options?.signal?.aborted).toBe(true)
          expect(settled).not.toHaveBeenCalled()
          expect(cancel).not.toHaveBeenCalled()
          release()
          await act(async () => {
            await request
          })
          expect(settled).toHaveBeenCalledWith({ unchanged: false, file })
          expect(preview()?.textContent).toBe('Other')
        },
      )
    } finally {
      await client.close()
    }
  })

  it.each([
    { label: 'weak revision', file: { ...file, revision: 'weak:0:0' } },
    { label: 'uppercase digest', file: { ...file, revision: 'A'.repeat(64) } },
    { label: 'truncated text', file: { ...file, truncated: true } },
    { label: 'binary file', file: { ...file, binary: true } },
    { label: 'a different path', file: { ...file, path: `src/${path}` } },
    { label: 'a missing body', file: fileInfo },
  ] satisfies { label: string; file: SessionWorkspaceReadResult }[])(
    'uses a full read with $label',
    async ({ file: initial }) => {
      const { client, session, full, readIfChanged } = await setup()
      try {
        full.mockReturnValueOnce(initial)
        const update = show(session)
        await select()
        if (!('text' in initial)) expect(q('[data-testid="file-read-error"]')).not.toBeNull()
        else expect(meta()).not.toBeNull()
        full.mockReturnValueOnce({ ...file, text: 'Full', size: 4 })
        await update(1)
        expect(readIfChanged).not.toHaveBeenCalled()
        expect(preview()?.textContent).toBe('Full')
      } finally {
        await client.close()
      }
    },
  )

  it.each([
    'from an older SDK',
    'from the permission facade',
    'from the plugin adapter',
    'from a rewrapped proxy',
  ])('reads full text %s', async (mode) => {
    const { client, session, makeSession, full, verify } = await setup()
    try {
      let selected = session
      if (mode === 'from the permission facade') {
        selected = await client.session.load('s', { cwd: '/w', permission: 'read-only' })
        const subscription = client.sessions.get('s')
        if (!subscription) throw new Error('Missing SDK subscription for the permission facade')
        makeSession(subscription)
        expect(selected.client).toBeUndefined()
      } else if (mode === 'from an older SDK') {
        Object.defineProperty(session, 'workspaceReadIfChanged', { value: undefined })
      }
      const view =
        mode === 'from the plugin adapter'
          ? pluginSession(selected)
          : mode === 'from a rewrapped proxy'
            ? workbenchSessionView(workbenchSessionView(selected))
            : workbenchSessionView(selected)
      const update = show(view)
      await select()
      full.mockReturnValueOnce({ ...file, text: 'Full', size: 4 })
      await update(1)
      expect(verify).not.toHaveBeenCalled()
      expect(preview()?.textContent).toBe('Full')
    } finally {
      await client.close()
    }
  })

  it('observes the first SDK binding through a Dock view created before attach', async () => {
    const { client, makeSession, full, verify } = await setup()
    const { session } = makeSession()
    try {
      const update = show(workbenchSessionView(session))
      full.mockReturnValueOnce({ ...file, text: 'Before attach', size: 13 })
      await select()
      expect(preview()?.textContent).toBe('Before attach')

      await act(async () => session.attach())
      expect(preview()).toBeNull()
      expect(full).toHaveBeenCalledTimes(1)
      full.mockReturnValueOnce({ ...file, text: 'After attach', size: 12 })
      await update(1)
      expect(preview()?.textContent).toBe('After attach')
      expect(full).toHaveBeenCalledTimes(2)
      expect(verify).not.toHaveBeenCalled()
      await update(2)
      expect(verify).toHaveBeenCalledWith({ sessionId: 's', path, revision })
      expect(preview()?.textContent).toBe('After attach')
    } finally {
      await client.close()
    }
  })

  it('does not initialize through a lookalike with a connected client and a strong revision', async () => {
    const facade = fakeSession({ read: () => ({ revision }) })
    const initialize = vi.fn(async () => ({}))
    const conditional = vi.fn(async () => unchanged)
    Object.assign(facade, {
      client: { connectionState: 'connected', initialize },
      workspaceReadIfChanged: conditional,
    })
    const update = show(workbenchSessionView(facade))
    await select()
    await update(1)
    expect(preview()?.textContent).toBe(TEXT[path])
    expect(facade.workspaceRead).toHaveBeenCalledTimes(2)
    expect(conditional).not.toHaveBeenCalled()
    expect(initialize).not.toHaveBeenCalled()
  })

  it.each(['revoked access', 'a mismatched revision'])(
    'clears text after %s and ignores a late cancelled verification',
    async (failure) => {
      const { client, session, full, verify, cancel, readIfChanged } = await setup()
      try {
        full.mockReturnValueOnce({ ...file, text: 'Previous', size: 8 })
        const update = show(session)
        await select()
        let finish!: (value: unknown) => void
        verify.mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve
          }),
        )
        await update(1)
        const signal = readIfChanged.mock.lastCall?.[2]?.signal
        expect(preview()?.textContent).toBe('Previous')
        if (failure === 'revoked access')
          verify.mockImplementationOnce(() => {
            throw rpcError('CAPABILITY_DENIED')
          })
        else verify.mockReturnValueOnce({ ...unchanged, revision: 'b'.repeat(64) })
        await update(2)
        expect(signal?.aborted).toBe(true)
        expect(cancel).toHaveBeenCalledWith({ sessionId: 's', requestId: expect.any(String) })
        expect(preview()).toBeNull()
        expect(q('[data-testid="file-read-error"]')).not.toBeNull()
        expect(full).toHaveBeenCalledTimes(1)
        await act(async () => finish(unchanged))
        expect(preview()).toBeNull()
        full.mockReturnValueOnce({ ...file, text: 'Restored', size: 8 })
        await act(async () => click('[data-testid="file-read-retry"]'))
        expect(preview()?.textContent).toBe('Restored')
      } finally {
        await client.close()
      }
    },
  )

  it.each(['settled', 'pending'])(
    'waits for an explicit trigger after replacing the connection of a %s read',
    async (state) => {
      const { client, session, full, verify, initialize, drop } = await setup()
      try {
        const update = show(session)
        full.mockReturnValueOnce({ ...file, text: 'Old connection', size: 14 })
        await select()
        expect(preview()?.textContent).toBe('Old connection')
        let finish = () => {}
        if (state === 'pending') {
          verify.mockReturnValueOnce(
            new Promise((resolve) => {
              finish = () => resolve(unchanged)
            }),
          )
          await update(1)
          expect(verify).toHaveBeenCalledTimes(1)
        }
        expect(initialize).toHaveBeenCalledTimes(1)
        const disconnected = new Promise<void>((resolve) => client.on('reconnecting', () => resolve()))
        const recovered = new Promise<void>((resolve) => client.on('reconnected', () => resolve()))
        await act(async () => {
          drop()
          await disconnected
        })
        expect(preview()).toBeNull()
        expect(q('[data-testid="file-read-retry"]')).not.toBeNull()
        await act(async () => {
          await recovered
          finish()
        })
        expect(preview()).toBeNull()
        expect(full).toHaveBeenCalledTimes(1)
        expect(initialize).toHaveBeenCalledTimes(2)
        full.mockReturnValueOnce({ ...file, text: 'New connection', size: 14 })
        if (state === 'pending') await update(2)
        else await act(async () => click('[data-testid="file-read-retry"]'))
        expect(full).toHaveBeenCalledTimes(2)
        expect(preview()?.textContent).toBe('New connection')
        expect(initialize).toHaveBeenCalledTimes(2)
      } finally {
        await client.close()
      }
    },
  )

  it('preserves Before across a same-session reconnect only after a fresh authorized read', async () => {
    const { client, session, handlers, drop } = await setup({ changeSummary: true })
    const changed = {
      path,
      kind: 'modified',
      basis: 'session',
      diffStatus: 'available',
      freshness: 'current',
      afterRevision: revision,
      currentRevision: revision,
      effects: [],
    } as const
    const revisionOf = (text: string, selectedPath = path) => ({
      scope: 'session',
      revision,
      observedAt: file.observedAt,
      fromSeq: 1,
      toSeq: 3,
      turn: 1,
      truncated: false,
      unrecorded: false,
      files: [changed],
      selected: {
        ...changed,
        path: selectedPath,
        beforeRevision: 'b'.repeat(64),
        diff: `@@ -1 +1 @@\n-${text}\n+after\n`,
      },
    })
    const newer = deferred<ReturnType<typeof revisionOf>>()
    const detail = vi.fn<(params: { path: string }) => unknown>(({ path }) => revisionOf('fresh', path))
    handlers.set('_agnes/v1/session.workspace.changes', detail as (params: unknown) => unknown)
    const view = workbenchSessionView(session)
    const t = createCatalogTranslator(workbenchLocaleCatalog, 'en')
    const render = (selectedPath = path, root = '/w', active = view) =>
      act(async () =>
        renderRegion(
          host,
          <ChangesPanel
            context={{
              t,
              data: { session: active, workspace: { name: 'Work', path: root } },
              selection: { sessionId: active.id, path: selectedPath },
            }}
          />,
        ),
      )
    const diff = () => q('[data-testid=changes-diff]')?.textContent
    const beforeSelected = () =>
      (q('[data-testid=changes-version-before]') as HTMLInputElement | null)?.checked
    try {
      detail.mockReturnValueOnce(revisionOf('old connection'))
      await render()
      await vi.waitFor(() => expect(diff()).toContain('old connection'))
      await act(async () => click('[data-testid=changes-version-before]'))
      expect(beforeSelected()).toBe(true)
      expect(diff()).toContain('old connection')

      detail.mockReturnValueOnce(newer.promise)
      const disconnected = new Promise<void>((resolve) => client.on('reconnecting', () => resolve()))
      const recovered = new Promise<void>((resolve) => client.on('reconnected', () => resolve()))
      await act(async () => {
        drop()
        await disconnected
      })
      expect(diff()).toBeUndefined()
      await act(async () => recovered)
      await vi.waitFor(() => expect(detail).toHaveBeenCalledTimes(2))
      expect(diff()).toBeUndefined()
      await act(async () => newer.resolve(revisionOf('new connection')))
      expect(diff()).toContain('new connection')
      expect(diff()).not.toContain('old connection')
      expect(beforeSelected()).toBe(true)

      detail.mockImplementationOnce(() => {
        throw rpcError('CAPABILITY_DENIED')
      })
      await act(async () => click('[data-testid=changes-refresh]'))
      expect(diff()).toBeUndefined()
      await act(async () => click('[data-testid=changes-refresh]'))
      expect(diff()).toContain('fresh')
      expect(beforeSelected()).toBe(false)

      await act(async () => click('[data-testid=changes-version-before]'))
      await render('main.ts')
      expect(beforeSelected()).toBe(false)
      await act(async () => click('[data-testid=changes-version-before]'))
      await render('main.ts', '/other')
      expect(beforeSelected()).toBe(false)
      await act(async () => click('[data-testid=changes-version-before]'))
      const replacement = {
        id: session.id,
        workspaceChanges: async () => revisionOf('new identity', 'main.ts'),
      } as unknown as Session
      await render('main.ts', '/other', replacement)
      expect(diff()).toContain('new identity')
      expect(beforeSelected()).toBe(false)
    } finally {
      newer.resolve(revisionOf('unused'))
      await act(async () => unmountRegion(host))
      await client.close()
    }
  })

  it.each(['late success', 'late failure', 'failed restore'])(
    'clears both tabs during same-object reclaim with %s',
    async (outcome) => {
      const { client, session, full, verify, readIfChanged, load, attach, prompt } = await setup()
      const loading = deferred<object>()
      const attaching = deferred<object>()
      const retired = deferred<unknown>()
      try {
        const position = { cwd: session.cwd, generation: session.generation, attached: session.attached }
        const update = show(session)
        full.mockReturnValueOnce({ ...file, text: 'Old story', size: 9 })
        await select()
        full.mockReturnValueOnce({ ...file, path: 'main.ts', text: 'Old main', size: 8 })
        await select('main.ts')
        verify.mockReturnValueOnce(retired.promise)
        await update(1)
        const signal = readIfChanged.mock.lastCall?.[2]?.signal
        expect(preview()?.textContent).toBe('Old main')
        expect(signal?.aborted).toBe(false)

        prompt.mockImplementationOnce(() => {
          throw rpcError('SESSION_NOT_FOUND', { sessionId: 's' })
        })
        let cancelledBeforeLoad = false
        load.mockImplementationOnce(() => {
          cancelledBeforeLoad = signal?.aborted === true
          return loading.promise
        })
        attach.mockReturnValueOnce(attaching.promise)
        const recovering = session.prompt('After reclaim').catch((error: unknown) => error)
        await act(async () => vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1)))
        expect(session).toMatchObject(position)
        expect(cancelledBeforeLoad).toBe(true)
        expect(preview()).toBeNull()
        expect(qa('[data-testid="file-tab"]')).toHaveLength(2)
        await update(2)
        expect(full).toHaveBeenCalledTimes(2)
        expect(verify).toHaveBeenCalledTimes(1)

        if (outcome === 'failed restore') {
          await act(async () => {
            loading.reject(rpcError('CAPABILITY_DENIED'))
            expect(await recovering).toBeInstanceOf(Error)
          })
          await act(async () => click('[data-testid="file-read-retry"]'))
          expect(full).toHaveBeenCalledTimes(2)
        } else {
          await act(async () => {
            loading.resolve({})
            await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(2))
          })
          await update(3)
          expect(full).toHaveBeenCalledTimes(2)
          await act(async () => {
            attaching.resolve({ generation: position.generation, lastSeq: 0, resolvedProfileHash: null })
            expect(await recovering).toMatchObject({ stopReason: 'end_turn' })
          })
          expect(client.sessions.get('s')).toBe(session)
          expect(session).toMatchObject(position)
          expect(preview()).toBeNull()
          expect(full).toHaveBeenCalledTimes(2)
          full.mockReturnValueOnce({ ...file, text: 'New story', size: 9 })
          await act(async () =>
            click(`[data-testid="file-tab"][data-path="${path}"] [data-testid="file-tab-select"]`),
          )
          expect(full).toHaveBeenLastCalledWith({ sessionId: 's', path })
          expect(preview()?.textContent).toBe('New story')
        }
        await act(async () => {
          if (outcome === 'late success')
            retired.resolve({
              unchanged: false,
              file: { ...file, path: 'main.ts', text: 'Late main', size: 9 },
            })
          else retired.reject(rpcError('CAPABILITY_DENIED'))
        })
        expect(preview()?.textContent).toBe(outcome === 'failed restore' ? undefined : 'New story')
        expect(verify).toHaveBeenCalledTimes(1)
      } finally {
        loading.resolve({})
        attaching.resolve({ generation: 1, lastSeq: 0, resolvedProfileHash: null })
        retired.resolve(unchanged)
        await client.close()
      }
    },
  )

  it('clears previews on detach and close without refreshing on reattach', async () => {
    const { client, session, full, verify } = await setup()
    try {
      const update = show(session)
      full.mockReturnValueOnce({ ...file, text: 'Before detach', size: 13 })
      await select()
      await act(async () => session.detach())
      expect(preview()).toBeNull()
      await update(1)
      expect(full).toHaveBeenCalledTimes(1)
      await act(async () => session.attach())
      expect(preview()).toBeNull()
      expect(full).toHaveBeenCalledTimes(1)
      full.mockReturnValueOnce({ ...file, text: 'After attach', size: 12 })
      await update(2)
      expect(preview()?.textContent).toBe('After attach')
      await act(async () => session.onClosed())
      expect(preview()).toBeNull()
      await update(3)
      expect(preview()).toBeNull()
      expect(full).toHaveBeenCalledTimes(2)
      expect(verify).not.toHaveBeenCalled()
    } finally {
      await client.close()
    }
  })

  it('keeps the remaining panel subscribed when another panel releases its copy', async () => {
    const { client, session, full, verify } = await setup()
    const context = {
      t: createCatalogTranslator(workbenchLocaleCatalog, 'en'),
      data: { session, disabled: false, mention: vi.fn(), workspace: { name: 'Work', path: '/w' } },
    }
    const render = (alsoShowSecond: boolean, upto = 0) =>
      act(async () =>
        renderRegion(
          host,
          <>
            <FilesPanel context={{ ...context, data: { ...context.data, timeline: { upto } } }} />
            {alsoShowSecond && <FilesPanel context={context} />}
          </>,
        ),
      )
    localStorage.setItem(FILE_TABS_KEY(session.id), JSON.stringify({ tabs: [path], active: path }))
    try {
      full.mockReturnValue({ ...file, text: 'Before reopen', size: 13 })
      await render(true)
      expect(qa('[data-testid="file-preview"]').map((element) => element.textContent)).toEqual([
        'Before reopen',
        'Before reopen',
      ])
      await render(false)
      const callsBeforeReopen = full.mock.calls.length
      await act(async () => expect(await client.session.load(session.id, { cwd: '/w' })).toBe(session))
      expect(preview()).toBeNull()
      expect(qa('[data-testid="file-tab"]')).toHaveLength(1)
      expect(full).toHaveBeenCalledTimes(callsBeforeReopen)
      expect(verify).not.toHaveBeenCalled()
      full.mockReturnValueOnce({ ...file, text: 'After reopen', size: 12 })
      await render(false, 1)
      expect(preview()?.textContent).toBe('After reopen')
      expect(full).toHaveBeenCalledTimes(callsBeforeReopen + 1)
      expect(verify).not.toHaveBeenCalled()
    } finally {
      await client.close()
    }
  })

  it('only revalidates the active tab and reads a closed tab from scratch when reopened', async () => {
    const { client, session, full, verify } = await setup()
    try {
      const update = show(session)
      await select()
      const other = { ...file, path: 'main.ts', revision: 'b'.repeat(64), text: 'Other', size: 5 }
      full.mockReturnValueOnce(other)
      verify.mockReturnValueOnce({ unchanged: true, path: other.path, revision: other.revision })
      await select(other.path)
      await update(1)
      expect(verify.mock.calls).toEqual([[{ sessionId: 's', path: other.path, revision: other.revision }]])
      await act(async () =>
        click(`[data-testid="file-tab"][data-path="${path}"] [data-testid="file-tab-select"]`),
      )
      expect(verify).toHaveBeenLastCalledWith({ sessionId: 's', path, revision })
      expect(preview()?.textContent).toBe('')
      verify.mockReturnValueOnce({ unchanged: true, path: other.path, revision: other.revision })
      await act(async () =>
        click(`[data-testid="file-tab"][data-path="${path}"] [data-testid="file-tab-close"]`),
      )
      expect(preview()?.textContent).toBe('Other')
      full.mockReturnValueOnce({ ...file, text: 'Reopened', size: 8 })
      await select()
      expect(full).toHaveBeenLastCalledWith({ sessionId: 's', path })
      expect(preview()?.textContent).toBe('Reopened')
    } finally {
      await client.close()
    }
  })

  it.each(['workspace', 'generation', 'session object'])(
    'starts with a full read after changing the %s',
    async (boundary) => {
      const { client, session, verify, full, makeSession, attach } = await setup()
      try {
        const update = show(session)
        full.mockReturnValueOnce({ ...file, text: 'Old authority', size: 13 })
        await select()
        full.mockReturnValueOnce({ ...file, text: 'New authority', size: 13 })
        if (boundary === 'generation') {
          attach.mockReturnValueOnce({ generation: 2, lastSeq: 0, resolvedProfileHash: null })
          await act(async () => session.attach())
          expect(session.generation).toBe(2)
          expect(preview()).toBeNull()
        }
        await update(
          1,
          boundary === 'session object' ? makeSession().session : session,
          boundary === 'workspace' ? '/other' : '/w',
        )
        expect(verify).not.toHaveBeenCalled()
        expect(full).toHaveBeenCalledTimes(2)
        expect(preview()?.textContent).toBe('New authority')
      } finally {
        await client.close()
      }
    },
  )
})

it.each(['success', 'failure'])('clears unreadable files and ignores late read %s', async (outcome) => {
  const session = fakeSession()
  const context = mount(session, { data: { session, timeline: { upto: 1 }, mention: vi.fn() } })
  await open('portal.html')
  const read = vi.mocked(session.workspaceRead)
  const oldFile = await read.mock.results[0]?.value
  if (!oldFile) throw new Error('Missing initial file read')
  const preview = () => q('[data-testid="file-preview"]')?.textContent
  const update = (upto: number, current = session) =>
    act(async () =>
      renderRegion(
        host,
        <FilesPanel
          context={{ ...context, data: { session: current, timeline: { upto }, mention: vi.fn() } }}
        />,
      ),
    )
  type ReadResult = Awaited<ReturnType<Session['workspaceRead']>>
  const deferRead = (current = session) => {
    let resolve!: (value: ReadResult) => void
    let reject!: (error: Error) => void
    const promise = new Promise<ReadResult>((onResolve, onReject) => {
      resolve = onResolve
      reject = onReject
    })
    vi.mocked(current.workspaceRead).mockReturnValueOnce(promise)
    return { resolve, reject }
  }
  const settleLate = (pending: ReturnType<typeof deferRead>, value: ReadResult = oldFile) =>
    act(async () => {
      if (outcome === 'success') pending.resolve(value)
      else pending.reject(new Error('Superseded read failed'))
    })
  const signal = (current = session) => vi.mocked(current.workspaceRead).mock.lastCall?.[1]?.signal

  const closed = deferRead()
  await update(2)
  const closedSignal = signal()
  click('[data-testid="file-tab-close"]')
  expect(closedSignal?.aborted).toBe(true)
  expect(q('[data-testid="file-pane"]')).toBeNull()
  const reopened = deferRead()
  click('[data-path="portal.html"]')
  expect(q('[data-testid="file-read-loading"]')).not.toBeNull()
  await act(async () => reopened.resolve({ ...oldFile, text: 'Reopened' }))
  await settleLate(closed)
  expect(preview()).toBe('Reopened')

  const switched = deferRead()
  await update(3)
  const switchedSignal = signal()
  const other = deferRead()
  click('[data-path="main.ts"]')
  expect(switchedSignal?.aborted).toBe(true)
  const otherSignal = signal()
  expect(q('[data-testid="file-preview"]')).toBeNull()
  expect(q('[data-testid="file-read-loading"]')).not.toBeNull()
  await settleLate(switched)
  expect(q('[data-testid="file-read-loading"]')).not.toBeNull()
  expect(q('[data-testid="file-preview"]')).toBeNull()
  expect(q('[data-testid="file-read-error"]')).toBeNull()
  const returned = deferRead()
  click('[data-path="portal.html"]')
  expect(otherSignal?.aborted).toBe(true)
  expect(signal()?.aborted).toBe(false)
  expect(preview()).toBe('Reopened')
  await act(async () => returned.resolve({ ...oldFile, text: 'Returned' }))
  await settleLate(other, { ...oldFile, path: 'main.ts', text: 'Other' })
  expect(preview()).toBe('Returned')
  expect(q('[data-testid="file-read-error"]')).toBeNull()

  const refreshed = deferRead()
  await update(4)
  const refreshedSignal = signal()
  read.mockResolvedValueOnce({ ...oldFile, revision: 'new', text: '<h1>New</h1>' })
  await update(5)
  expect(refreshedSignal?.aborted).toBe(true)
  await settleLate(refreshed)
  expect(preview()).toContain('New')
  const revoked = deferRead()
  await update(6)
  read.mockRejectedValueOnce(new Error('Permission revoked or file deleted'))
  await update(7)
  await settleLate(revoked)
  expect(q('[data-testid="file-preview"]')).toBeNull()
  expect(q('[data-testid="file-read-error"]')).not.toBeNull()
  read.mockResolvedValueOnce(oldFile)
  click('[data-testid="file-read-retry"]')
  await vi.waitFor(() => expect(preview()).toBe(oldFile.text))

  const previous = deferRead()
  await update(8)
  const previousSignal = signal()
  const replacement = fakeSession()
  const current = deferRead(replacement)
  await update(8, replacement)
  expect(previousSignal?.aborted).toBe(true)
  expect(q('[data-testid="file-preview"]')).toBeNull()
  await act(async () => current.resolve({ ...oldFile, text: 'Replacement' }))
  await settleLate(previous)
  expect(preview()).toBe('Replacement')

  const unmounted = deferRead(replacement)
  await update(9, replacement)
  const unmountedSignal = signal(replacement)
  unmountRegion(host)
  expect(unmountedSignal?.aborted).toBe(true)
  await settleLate(unmounted)
  const restored = deferRead(replacement)
  mount(replacement)
  await vi.waitFor(() => expect(q('[data-testid="file-read-loading"]')).not.toBeNull())
  expect(q('[data-testid="file-preview"]')).toBeNull()
  await act(async () => restored.resolve({ ...oldFile, text: 'Restored' }))
  expect(preview()).toBe('Restored')
})

describe('file tabs', () => {
  it('opens each file in its own tab, reuses an open path and keeps the strip accessible', async () => {
    mount(fakeSession())
    await open('main.ts')
    await open('story.md')
    expect(qa('[data-testid="file-tab"]')).toHaveLength(2)
    expect(q('[data-testid="file-tab"][data-path="story.md"]')?.dataset.active).toBe('true')
    // A toolbar, not a tablist: a tablist may own only tabs, and each tab also needs a close button.
    expect(q('[data-testid="file-tabs"]')?.getAttribute('role')).toBe('toolbar')
    expect(
      q('[data-testid="file-tab"][data-path="story.md"] [data-testid="file-tab-select"]')?.getAttribute(
        'translate',
      ),
    ).toBe('no')
    expect(
      q('[data-testid="file-tab"][data-path="story.md"] [data-testid="file-tab-select"]')?.getAttribute(
        'aria-pressed',
      ),
    ).toBe('true')
    expect(
      q('[data-testid="file-tab"][data-path="main.ts"] [data-testid="file-tab-select"]')?.getAttribute(
        'aria-pressed',
      ),
    ).toBe('false')
    expect(q('#workbench-file-panel')?.getAttribute('aria-label')).toBe('Read-only file preview')
    // The highlighted tree row follows the active tab, not the last click.
    expect(q('[data-path="story.md"]')?.getAttribute('aria-pressed')).toBe('true')
    click('[data-path="main.ts"]')
    click('[data-path="main.ts"]')
    await vi.waitFor(() => expect(q('[data-testid="file-preview"]')?.textContent).toBe(TEXT['main.ts']))
    expect(qa('[data-testid="file-tab"]')).toHaveLength(2)
    expect(q('[data-path="main.ts"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(q('[data-path="story.md"]')?.getAttribute('aria-pressed')).toBe('false')
  })

  it('closes to the right neighbour, then the left, and returns focus to the tree after the last tab', async () => {
    mount(fakeSession())
    await open('main.ts')
    await open('story.md')
    await open('portal.html')
    const closeTab = (path: string) =>
      flushSync(() =>
        (
          q(`[data-testid="file-tab"][data-path="${path}"] [data-testid="file-tab-close"]`) as HTMLElement
        ).click(),
      )
    closeTab('story.md')
    expect(qa('[data-testid="file-tab"]').map((tab) => tab.dataset.path)).toEqual(['main.ts', 'portal.html'])
    expect(q('[data-testid="file-tab"][data-path="portal.html"]')?.dataset.active).toBe('true')
    expect(document.activeElement?.id).toBe('workbench-file-tab-1')
    closeTab('portal.html')
    expect(q('[data-testid="file-tab"][data-path="main.ts"]')?.dataset.active).toBe('true')
    expect(document.activeElement?.id).toBe('workbench-file-tab-0')
    closeTab('main.ts')
    expect(qa('[data-testid="file-tab"]')).toHaveLength(0)
    expect(q('.workbench-file-preview')).toBeNull()
    expect(q('.workbench-files-body')?.children).toHaveLength(1)
    expect(document.activeElement?.getAttribute('data-testid')).toBe('workspace-file')
  })

  it.each(['small', 'large'])('keeps each tab view mode and %s source scroll position', async (size) => {
    const text = size === 'large' ? 'a\n'.repeat(10_000) : TEXT['main.ts']
    mount(fakeSession({ read: (path) => (path === 'main.ts' ? { text, size: text?.length } : {}) }))
    await open('portal.html')
    click('[data-testid="file-view-preview"]')
    expect(q('[data-testid="file-rendered"]')).not.toBeNull()
    await open('main.ts')
    const pre = q('[data-testid="file-preview"]') as HTMLElement
    flushSync(() => {
      pre.scrollTop = 120
      pre.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    click('[data-testid="file-tab"][data-path="portal.html"] [data-testid="file-tab-select"]')
    await vi.waitFor(() => expect(q('[data-testid="file-rendered"]')).not.toBeNull())
    click('[data-testid="file-tab"][data-path="main.ts"] [data-testid="file-tab-select"]')
    await vi.waitFor(() => expect(q('[data-testid="file-preview"]')).not.toBeNull())
    expect((q('[data-testid="file-preview"]') as HTMLElement).scrollTop).toBe(120)
    const saved = JSON.parse(localStorage.getItem(FILE_TABS_KEY('s')) ?? '{}')
    expect(saved.modes['portal.html']).toBe('preview')
    expect(q('[data-testid="file-preview"]')?.textContent).toBe(text)
    click('[data-testid="file-tab"][data-path="main.ts"] [data-testid="file-tab-close"]')
    await open('main.ts')
    expect(q('[data-testid="file-preview"]')?.scrollTop).toBe(0)
    expect(q('[data-testid="file-preview"]')?.textContent).toBe(text)
  })

  it('restores the open tabs per session and ignores damaged storage', async () => {
    mount(fakeSession())
    await open('main.ts')
    await open('story.md')
    unmountRegion(host)
    mount(fakeSession())
    await vi.waitFor(() => expect(qa('[data-testid="file-tab"]')).toHaveLength(2))
    await vi.waitFor(() => expect(q('[data-testid="file-meta"] time')?.title).toBe('rev-story.md'))
    expect(q('[data-testid="file-preview"]')?.textContent).toBe(TEXT['story.md'])
    // Another session reads its own list, not this one.
    unmountRegion(host)
    const other = fakeSession()
    Object.defineProperty(other, 'id', { value: 'other' })
    mount(other)
    await vi.waitFor(() => expect(q('[data-path="main.ts"]')).not.toBeNull())
    expect(qa('[data-testid="file-tab"]')).toHaveLength(0)
    unmountRegion(host)
    localStorage.setItem(
      FILE_TABS_KEY('s'),
      JSON.stringify({
        tabs: ['portal.html', 'portal.html', 7, null, ''],
        active: 'gone',
        modes: { 'portal.html': 'preview' },
      }),
    )
    mount(fakeSession())
    await vi.waitFor(() => expect(qa('[data-testid="file-tab"]')).toHaveLength(1))
    await vi.waitFor(() => expect(q('[data-testid="file-rendered"]')).not.toBeNull())
    unmountRegion(host)
    localStorage.setItem(FILE_TABS_KEY('s'), '{not json')
    mount(fakeSession())
    await vi.waitFor(() => expect(q('[data-path="main.ts"]')).not.toBeNull())
    expect(qa('[data-testid="file-tab"]')).toHaveLength(0)
  })

  it('reveals the restored tab in the tree by opening its folders', async () => {
    localStorage.setItem(
      FILE_TABS_KEY('s'),
      JSON.stringify({ tabs: ['src/util.ts', 'story.md'], active: 'src/util.ts' }),
    )
    mount(fakeSession())
    await vi.waitFor(() => expect(q('[data-path="src/util.ts"]')?.getAttribute('aria-pressed')).toBe('true'))
    expect(q('[data-path="src"]')?.getAttribute('aria-expanded')).toBe('true')
    // The other restored tab stays available without expanding anything else.
    expect(qa('[data-testid="file-tab"]')).toHaveLength(2)
  })

  it('keeps a failed read inside its own tab', async () => {
    const session = fakeSession()
    const read = session.workspaceRead as unknown as ReturnType<typeof vi.fn>
    const original = read.getMockImplementation() as (path: string) => Promise<object>
    read.mockImplementation(async (path: string) => {
      if (path === 'story.md') throw new Error('Permission denied for story.md')
      return original(path)
    })
    mount(session)
    await open('portal.html')
    click('[data-path="story.md"]')
    await vi.waitFor(() => expect(q('[data-testid="file-read-error"]')).not.toBeNull())
    expect(q('[data-testid="file-preview"]')).toBeNull()
    click('[data-testid="file-tab"][data-path="portal.html"] [data-testid="file-tab-select"]')
    await vi.waitFor(() => expect(q('[data-testid="file-preview"]')?.textContent).toBe(TEXT['portal.html']))
    expect(q('[data-testid="file-read-error"]')).toBeNull()
    click('[data-testid="file-tab"][data-path="story.md"] [data-testid="file-tab-select"]')
    await vi.waitFor(() => expect(q('[data-testid="file-read-error"]')).not.toBeNull())
    expect(q('[data-testid="file-preview"]')).toBeNull()
  })

  it('re-reads only the active tab on ledger changes', async () => {
    const session = fakeSession()
    const context = mount(session, { data: { session, timeline: { upto: 1 }, mention: vi.fn() } })
    await open('main.ts')
    click('[data-path="story.md"]')
    await vi.waitFor(() => expect(q('[data-testid="file-meta"] time')?.title).toBe('rev-story.md'))
    const read = vi.mocked(session.workspaceRead)
    const before = read.mock.calls.length
    await act(async () =>
      renderRegion(
        host,
        <FilesPanel context={{ ...context, data: { session, timeline: { upto: 2 }, mention: vi.fn() } }} />,
      ),
    )
    await vi.waitFor(() => expect(read.mock.calls.length).toBe(before + 1))
    expect(read.mock.calls.at(-1)?.[0]).toBe('story.md')
  })

  it('caps open tabs and says why a new one was refused', async () => {
    const entries = Array.from({ length: MAX_FILE_TABS + 1 }, (_, index) => ({
      name: `f${index}.ts`,
      kind: 'file' as const,
    }))
    mount(fakeSession({ entries: { '': entries } }))
    await vi.waitFor(() => expect(q('[data-path="f0.ts"]')).not.toBeNull())
    for (let index = 0; index < MAX_FILE_TABS; index += 1) click(`[data-path="f${index}.ts"]`)
    await vi.waitFor(() => expect(qa('[data-testid="file-tab"]')).toHaveLength(MAX_FILE_TABS))
    click(`[data-path="f${MAX_FILE_TABS}.ts"]`)
    expect(qa('[data-testid="file-tab"]')).toHaveLength(MAX_FILE_TABS)
    expect(q('[data-testid="files-tabs-limit"]')?.textContent).toBe(
      'Up to 20 files can be open at once. Close one first.',
    )
  })

  it('tells same-named files apart by their folder', async () => {
    mount(
      fakeSession({
        entries: {
          '': [
            { name: 'src', kind: 'directory' },
            { name: 'test', kind: 'directory' },
          ],
          src: [{ name: 'util.ts', kind: 'file' }],
          test: [{ name: 'util.ts', kind: 'file' }],
        },
      }),
    )
    await vi.waitFor(() => expect(q('[data-path="src"]')).not.toBeNull())
    click('[data-path="src"]')
    await open('src/util.ts')
    click('[data-path="test"]')
    await open('test/util.ts')
    expect(qa('.workbench-file-tab-name').map((element) => element.textContent)).toEqual([
      'src/util.ts',
      'test/util.ts',
    ])
  })
})
