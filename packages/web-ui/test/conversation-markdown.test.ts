/** @vitest-environment happy-dom */

import { ConversationMarkdown, StaticPluginMarkdown } from '@agnes/web-ui/conversation'
import type { Window as HappyWindow } from 'happy-dom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { zhT } from './locale.js'

let host: HTMLDivElement
let root: Root
let previousIframeLoading: boolean

beforeEach(() => {
  const settings = (window as unknown as HappyWindow).happyDOM.settings
  previousIframeLoading = settings.disableIframePageLoading
  settings.disableIframePageLoading = true
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.useRealTimers()
  ;(window as unknown as HappyWindow).happyDOM.settings.disableIframePageLoading = previousIframeLoading
})

async function render(
  source: string,
  part: 'body' | 'thinking' = 'body',
  theme: 'light' | 'dark' = 'light',
  onCopy?: (text: string) => Promise<void>,
) {
  await act(async () =>
    root.render(createElement(ConversationMarkdown, { source, part, theme, onCopy, t: zhT })),
  )
}

it('renders native installed documentation without addresses the browser could fetch', async () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const source = [
    '# Queue notes',
    '',
    '- Use the **primary** queue.',
    '',
    '> An example',
    '',
    '| Queue | Mode |',
    '| --- | --- |',
    '| General | Local |',
    '',
    '`<img src="https://docs.example.test/code">`',
    '',
    '```txt',
    '<iframe src="https://docs.example.test/code"></iframe>',
    '```',
    '',
    '<img src="https://docs.example.test/html">',
    '',
    '![queue diagram](https://docs.example.test/image) https://docs.example.test/bare <https://docs.example.test/angle>',
    '',
    '[relative](../guide) [network](//docs.example.test/network) [fragment](#notes) [http](http://docs.example.test/plain)',
    '[account](https://reader@docs.example.test/private) [control](https://docs.example.test/%0A) [scheme](mailto:guide@example.test)',
    '[Guide](https://docs.example.test/guide?q=one&amp;page=two)',
  ].join('\n')
  await act(async () => root.render(createElement(StaticPluginMarkdown, { source, locale: 'en' })))
  expect(host.querySelector('[lang="en"] h1')?.textContent).toBe('Queue notes')
  expect(host.querySelector('li strong')?.textContent).toBe('primary')
  expect(host.querySelector('blockquote')?.textContent).toContain('An example')
  expect(host.querySelector('tbody td:last-child')?.textContent).toBe('Local')
  expect(host.querySelector('p code')?.textContent).toBe('<img src="https://docs.example.test/code">')
  expect(host.querySelector('pre code')?.textContent).toContain(
    '<iframe src="https://docs.example.test/code">',
  )
  expect(host.querySelector('iframe, img, svg, a, [href], [src], [srcset], [style]')).toBeNull()
  expect(host.textContent).toContain('<img src="https://docs.example.test/html">')
  expect(host.textContent).toContain('queue diagram')
  expect(host.textContent).toContain('https://docs.example.test/bare')
  expect(host.textContent).toContain('<https://docs.example.test/angle>')
  expect(host.textContent).toContain('relative network fragment http')
  const links = host.querySelectorAll<HTMLButtonElement>('button[role="link"]')
  expect(links).toHaveLength(1)
  const link = links[0]
  expect(link?.textContent).toContain('Guide')
  expect(link?.textContent).toContain('https://docs.example.test/guide?q=one&page=two')
  expect(open).not.toHaveBeenCalled()
  await act(async () => link?.click())
  expect(open).toHaveBeenCalledExactlyOnceWith(
    'https://docs.example.test/guide?q=one&page=two',
    '_blank',
    'noopener,noreferrer',
  )
  const desktop = vi.fn()
  vi.stubGlobal('agnesDesktopOpenLink', desktop)
  try {
    await act(async () => link?.click())
    expect(desktop).toHaveBeenCalledExactlyOnceWith('https://docs.example.test/guide?q=one&page=two')
    expect(open).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('renders declaration links as inert labels and images as alt text', async () => {
  await act(async () =>
    root.render(
      createElement(StaticPluginMarkdown, {
        source: '[Open **guide**](https://example.test/secret)\n\n![Diagram](https://example.test/image)',
        locale: 'en',
        inertLinks: true,
      }),
    ),
  )
  expect(host.querySelector('strong')?.textContent).toBe('guide')
  expect(host.textContent).toContain('Diagram')
  expect(host.textContent).not.toContain('example.test')
  expect(host.querySelector('a, button, img, [data-docs-destination], [href], [src]')).toBeNull()
})

it('renders GFM blocks in body and thinking without interpreting user HTML', async () => {
  await render(
    '# 标题\n\n正文 **重点** 和 `inline()`\n\n- 第一项\n  - 子项\n\n> 引用\n\n| 名称 | 数值 |\n| :--- | ---: |\n| Agnes | 1 |\n\n<script>window.pwned = true</script>',
  )
  expect(host.querySelector('h1')?.textContent).toBe('标题')
  expect(host.querySelector('strong')?.textContent).toBe('重点')
  expect(host.querySelector('p code')?.textContent).toBe('inline()')
  expect(host.querySelector('ul ul li')?.textContent).toBe('子项')
  expect(host.querySelector('blockquote')?.textContent).toContain('引用')
  expect(host.querySelector('table tbody td:last-child')?.textContent).toBe('1')
  expect(host.querySelector('script')).toBeNull()
  expect(host.textContent).toContain('<script>window.pwned = true</script>')
  await render('ALPHA\nBETA\nGAMMA\n\n```\none\ntwo\n```')
  const lines = host.querySelector('.conversation-markdown p')
  if (!lines) throw Error('Markdown paragraph missing')
  expect([...lines.childNodes].map((node) => (node.nodeName === 'BR' ? '<br>' : node.textContent))).toEqual([
    'ALPHA',
    '<br>',
    'BETA',
    '<br>',
    'GAMMA',
  ])
  expect(host.querySelector('pre code')?.textContent?.trim()).toBe('one\ntwo')
  await render('思考 **文本**', 'thinking', 'dark')
  expect(host.querySelector('[data-conversation-markdown="thinking"] strong')?.textContent).toBe('文本')
  expect(host.querySelector('.x-markdown-dark')).not.toBeNull()
})

it('renders closed Mermaid in an opaque frame, keeps exact source copying and rejects foreign status', async () => {
  const onCopy = vi.fn().mockResolvedValue(undefined)
  const source = 'xychart-beta\n x-axis [1, 2, 3]\n y-axis "Loss" 0 --> 2\n line [1.5, 0.9, 0.7]'
  await render(`\`\`\`mermaid\n${source}\n\`\`\``, 'body', 'dark', onCopy)
  const frame = host.querySelector<HTMLIFrameElement>('iframe')
  if (!frame) throw Error('diagram frame missing')
  expect(frame.getAttribute('src')).toBe('/__agnes/mermaid-preview')
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
  const send = vi.fn()
  const frameWindow = { postMessage: send } as unknown as Window
  vi.spyOn(frame, 'contentWindow', 'get').mockReturnValue(frameWindow)
  Object.defineProperty(frame, 'clientWidth', { configurable: true, value: 840 })
  await act(async () => frame.dispatchEvent(new Event('load')))
  expect(send).toHaveBeenCalledWith({ type: 'agnes-mermaid-source', source, theme: 'dark', width: 840 }, '*')
  await act(async () =>
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: { type: 'agnes-mermaid-rendered', height: 9999 },
      }),
    ),
  )
  expect(frame.height).toBe('240')
  await act(async () =>
    window.dispatchEvent(
      new MessageEvent('message', {
        source: frameWindow,
        data: { type: 'agnes-mermaid-rendered', height: 9999 },
      }),
    ),
  )
  expect(frame.height).toBe('640')
  expect(host.textContent).not.toContain('正在绘制图表')
  await act(async () => host.querySelector<HTMLButtonElement>('.code-copy')?.click())
  expect(onCopy).toHaveBeenCalledWith(source)
  expect(host.querySelector('.mermaid-source')?.getAttribute('data-open')).toBe('false')
})

it('keeps failed or oversized Mermaid source accessible without exposing an error payload', async () => {
  await render('```mermaid\ninvalid diagram\n```')
  const frame = host.querySelector<HTMLIFrameElement>('iframe')
  if (!frame) throw Error('diagram frame missing')
  const frameWindow = { postMessage() {} } as unknown as Window
  vi.spyOn(frame, 'contentWindow', 'get').mockReturnValue(frameWindow)
  await act(async () =>
    window.dispatchEvent(
      new MessageEvent('message', {
        source: frameWindow,
        data: { type: 'agnes-mermaid-error', message: '<img src="https://example.test/private">' },
      }),
    ),
  )
  expect(host.querySelector('iframe')).toBeNull()
  expect(host.querySelector('.mermaid-source')?.getAttribute('data-open')).toBe('true')
  expect(host.querySelector('pre')?.textContent).toBe('invalid diagram')
  expect(host.textContent).toContain('图表未能绘制')
  expect(host.textContent).not.toContain('example.test')
  await act(async () => host.querySelector<HTMLButtonElement>('.mermaid-preview button')?.click())
  const retry = host.querySelector('iframe')
  if (!retry) throw Error('retry frame missing')
  vi.useFakeTimers()
  await act(async () => retry.dispatchEvent(new Event('load')))
  await act(async () => vi.advanceTimersByTime(15_001))
  expect(host.querySelector('iframe')).toBeNull()
  expect(host.textContent).toContain('图表未能绘制')
  vi.useRealTimers()
  await render(`\`\`\`mermaid\n${'x'.repeat(32001)}\n\`\`\``)
  expect(host.querySelector('iframe')).toBeNull()
  expect(host.textContent).toContain('图表超过预览限制')
  expect(host.querySelector('.mermaid-source')?.getAttribute('data-open')).toBe('true')
})

it('keeps images textual and rejects unsafe, relative and entity-encoded URLs', async () => {
  await render(
    '![diagram alt](https://example.test/diagram.png) [good](https://example.test/docs) [fragment](#notes) [relative](../notes) [data](data:text/html,hi) [encoded](java&#x73;cript:alert(1)) \\<img src="https://example.test/literal.png">',
  )
  expect(host.querySelector('img')).toBeNull()
  expect(host.textContent).toContain('diagram alt')
  expect(host.textContent).toContain('[relative](../notes)')
  expect(host.textContent).toContain('[data](data:text/html,hi)')
  expect(host.textContent).toContain('[encoded](java&#x73;cript:alert(1))')
  expect(host.textContent).toContain('<img src="https://example.test/literal.png">')
  expect([...host.querySelectorAll('a')].map((anchor) => anchor.getAttribute('href'))).toEqual([
    'https://example.test/docs',
    '#notes',
  ])
  expect(host.querySelector('a')?.getAttribute('rel')).toBe('noopener noreferrer')
})

it('keeps an external link query and shows the full target as the fallback title', async () => {
  await render('[文档](https://example.test/?a=1&b=2)')
  const anchor = host.querySelector('a')
  expect(anchor?.getAttribute('href')).toBe('https://example.test/?a=1&b=2')
  expect(anchor?.getAttribute('title')).toBe('https://example.test/?a=1&b=2')
})

it('resolves a reference and copies exact displayed code with success and failure feedback', async () => {
  const onCopy = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'))
  await render(
    '[文档][ref]\n\n[ref]: https://example.test/docs\n\n```ts\nshown code\n```',
    'body',
    'light',
    onCopy,
  )
  expect(host.querySelector('a')?.getAttribute('href')).toBe('https://example.test/docs')
  expect(host.querySelector('.code-language')?.textContent).toBe('ts')
  const button = host.querySelector<HTMLButtonElement>('.code-copy')
  expect(button?.getAttribute('aria-label')).toBe('复制代码')
  await act(async () => button?.click())
  expect(onCopy).toHaveBeenCalledWith('shown code')
  expect(button?.textContent).toBe('已复制')
  await act(async () => button?.click())
  expect(button?.textContent).toBe('复制失败')
})

it('preserves escaped tags in code and entities and literal dollars in prose without creating links or images', async () => {
  const collision = '\uE000AGH_LITERAL_0\uE001'
  await render(
    [
      'A \\<fee value="$"> B',
      'A \\<fee value="$$"> B',
      `${collision} \\<img src="https://example.test/p?a=1&amp;b=2"> \\<fee value="$">`,
      'Fish &amp; Chips and &lt;em&gt;literal&lt;/em&gt;',
      '`\\<img src="https://example.test/inline.png">`',
      '```txt\n\\<img src="https://example.test/code.png">\n```',
    ].join('\n\n'),
  )
  expect([...host.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
    'A <fee value="$"> B',
    'A <fee value="$$"> B',
    `${collision} <img src="https://example.test/p?a=1&b=2"> <fee value="$">`,
    'Fish & Chips and <em>literal</em>',
    '\\<img src="https://example.test/inline.png">',
  ])
  expect(host.querySelector('p code')?.textContent).toBe('\\<img src="https://example.test/inline.png">')
  expect(host.querySelector('pre code')?.textContent).toContain('\\<img src="https://example.test/code.png">')
  expect(host.querySelector('img, a, fee, em')).toBeNull()
})

it('keeps an unterminated escaped tag literal and does not autolink its URL', async () => {
  await render('前文 \\<img src="https://example.test/unclosed.png"\n\n[正常](https://example.test/docs)')
  expect(host.textContent).toContain('<img src="https://example.test/unclosed.png"')
  expect(host.querySelector('img')).toBeNull()
  expect([...host.querySelectorAll('a')].map((link) => link.getAttribute('href'))).toEqual([
    'https://example.test/docs',
  ])
  expect(host.textContent).not.toContain('AGH_LITERAL_')
})

it('sends a decoded heading fragment to the caller without changing the page hash', async () => {
  const onFragment = vi.fn()
  await act(async () =>
    root.render(
      createElement(ConversationMarkdown, {
        source: '[跳转](#reading-notes) [不安全](#bad%0Aname)',
        part: 'body',
        onFragment,
      }),
    ),
  )
  const before = location.hash
  await act(async () => host.querySelector('a')?.click())
  expect(onFragment).toHaveBeenCalledWith('reading-notes')
  expect(host.querySelectorAll('a')).toHaveLength(1)
  expect(location.hash).toBe(before)
})

it('restores copy feedback and ignores an asynchronous completion after unmount', async () => {
  vi.useFakeTimers()
  let complete: (() => void) | undefined
  const onCopy = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        complete = resolve
      }),
  )
  await render('```\nshown code\n```', 'body', 'light', onCopy)
  const button = host.querySelector<HTMLButtonElement>('.code-copy')
  await act(async () => {
    button?.click()
    complete?.()
  })
  expect(button?.textContent).toBe('已复制')
  await act(async () => vi.advanceTimersByTimeAsync(1_600))
  expect(button?.textContent).toBe('复制')
  await act(async () => button?.click())
  const timer = vi.spyOn(globalThis, 'setTimeout')
  const prior = timer.mock.calls.length
  await act(async () => root.unmount())
  await act(async () => complete?.())
  expect(timer.mock.calls.length).toBe(prior)
  root = createRoot(host)
})
