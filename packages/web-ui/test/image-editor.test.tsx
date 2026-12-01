/** @vitest-environment happy-dom */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ImageEditor, type ImageEditorSubmitPayload } from '../src/conversation/image-editor.js'
import { InlineMediaCard, type InlineMediaOpenDetail } from '../src/conversation/inline-media-card.js'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const roots: Root[] = []

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

describe('InlineMediaCard and ImageEditor', () => {
  afterEach(async () => {
    for (const root of roots.splice(0)) await act(async () => root.unmount())
    document.body.replaceChildren()
    vi.restoreAllMocks()
  })

  it('dispatches agnes:image-editor-open when clicking 编辑 on InlineMediaCard', async () => {
    const received: InlineMediaOpenDetail[] = []
    const listener = (event: Event) => {
      if (event instanceof CustomEvent) received.push(event.detail as InlineMediaOpenDetail)
    }
    window.addEventListener('agnes:image-editor-open', listener)
    const onDownload = vi.fn()
    try {
      const host = document.createElement('div')
      document.body.append(host)
      const root = createRoot(host)
      roots.push(root)
      await act(async () => {
        root.render(
          createElement(InlineMediaCard, {
            url: 'blob:test-kitten',
            name: 'kitten.png',
            sha256: 'a'.repeat(64),
            mime: 'image/png',
            sessionId: 'sess-1',
            isVideo: false,
            busy: false,
            zh: true,
            onDownload,
          }),
        )
      })
      const editBtn = host.querySelector('[data-testid="deliverable-image-edit"]') as HTMLButtonElement
      expect(editBtn.textContent).toBe('编辑')
      await act(async () => {
        editBtn.click()
      })
      expect(received).toEqual([
        {
          url: 'blob:test-kitten',
          name: 'kitten.png',
          sha256: 'a'.repeat(64),
          mime: 'image/png',
          sessionId: 'sess-1',
        },
      ])
      ;(host.querySelector('[data-testid="deliverable-image-download"]') as HTMLButtonElement).click()
      expect(onDownload).toHaveBeenCalledTimes(1)

      await act(async () => {
        root.render(
          createElement(InlineMediaCard, {
            url: 'blob:test-video',
            name: 'kitten.mp4',
            description: 'agnes-video-2.5-flash · kitten playing · 4s',
            sha256: 'c'.repeat(64),
            mime: 'video/mp4',
            sessionId: 'sess-1',
            isVideo: true,
            busy: false,
            zh: true,
            onDownload,
          }),
        )
      })
      const videoDownload = host.querySelector(
        '[data-testid="deliverable-video-download"]',
      ) as HTMLButtonElement
      expect(videoDownload).toBeTruthy()
      expect(videoDownload.className).toContain('deliverable-media-download-btn')
      expect(host.textContent).not.toContain('下载视频')
      expect(host.querySelector('[data-testid="deliverable-media-model"]')?.textContent).toContain(
        '生视频模型：agnes-video-2.5-flash',
      )
      videoDownload.click()
      expect(onDownload).toHaveBeenCalledTimes(2)

      // Ordinary non-model descriptions must not trigger a false-positive AI model badge.
      await act(async () => {
        root.render(
          createElement(InlineMediaCard, {
            url: 'blob:test-doc-img',
            name: 'arch.png',
            description: 'v1.0 · Architecture diagram',
            sha256: 'd'.repeat(64),
            mime: 'image/png',
            isVideo: false,
            busy: false,
            zh: true,
            onDownload,
          }),
        )
      })
      expect(host.querySelector('[data-testid="deliverable-media-model"]')).toBeNull()
    } finally {
      window.removeEventListener('agnes:image-editor-open', listener)
    }
  })

  it('supports remove background, aspect ratio resize, comment pins, and annotation edits', async () => {
    const submitted: ImageEditorSubmitPayload[] = []
    const onClose = vi.fn()
    const sha = 'b'.repeat(64)

    let rejectSubmit = false
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    roots.push(root)
    await act(async () => {
      root.render(
        createElement(ImageEditor, {
          url: 'blob:test-kitten',
          name: 'kitten.png',
          sha256: sha,
          mime: 'image/png',
          zh: true,
          onClose,
          onSubmit: (payload) => {
            if (rejectSubmit) return false
            submitted.push(payload)
            return true
          },
        }),
      )
    })

    // All 5 tools + drag handle exist in the floating dock.
    expect(host.querySelector('[data-testid="image-editor-drag-handle"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="image-editor-tool-annotate"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="image-editor-tool-comment"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="image-editor-tool-remove-bg"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="image-editor-tool-erase"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="image-editor-tool-resize"]')).toBeTruthy()

    // 1. Remove background
    await act(async () => {
      ;(host.querySelector('[data-testid="image-editor-tool-remove-bg"]') as HTMLButtonElement).click()
    })
    expect(submitted.at(-1)?.prompt).toContain('移除此图像的背景')
    expect(submitted.at(-1)?.prompt).toContain(`artifact://${sha}`)

    // 2. Resize 3:4
    await act(async () => {
      ;(host.querySelector('[data-testid="image-editor-tool-resize"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      ;(host.querySelector('[data-testid="image-editor-ratio-3:4"]') as HTMLButtonElement).click()
    })
    expect(submitted.at(-1)?.prompt).toContain('3:4')
    expect(submitted.at(-1)?.prompt).toContain(`artifact://${sha}`)

    // 3. Comment pin
    await act(async () => {
      ;(host.querySelector('[data-testid="image-editor-tool-comment"]') as HTMLButtonElement).click()
    })
    const wrap = host.querySelector('.agnes-image-editor-canvas-wrap') as HTMLDivElement
    vi.spyOn(wrap, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 200,
      right: 200,
      bottom: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    const canvas = host.querySelector('[data-testid="image-editor-canvas"]') as HTMLCanvasElement
    await act(async () => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 80, clientY: 60 }))
    })
    const pinInput = host.querySelector('[data-testid="image-editor-pin-input-1"]') as HTMLInputElement
    await act(async () => {
      setInputValue(pinInput, '戴上一顶红色毛线帽')
    })
    await act(async () => {
      ;(host.querySelector('[data-testid="image-editor-send"]') as HTMLButtonElement).click()
    })
    expect(submitted.at(-1)?.prompt).toContain('左 40%，上 30%')
    expect(submitted.at(-1)?.prompt).toContain('戴上一顶红色毛线帽')

    // 4. Annotate mode preserves user draft when onSubmit returns false, then resets once accepted
    await act(async () => {
      ;(host.querySelector('[data-testid="image-editor-tool-annotate"]') as HTMLButtonElement).click()
    })
    const promptInput = host.querySelector('[data-testid="image-editor-prompt-input"]') as HTMLInputElement
    await act(async () => {
      setInputValue(promptInput, '把背景换成樱花树下')
    })
    rejectSubmit = true
    await act(async () => {
      ;(host.querySelector('[data-testid="image-editor-send"]') as HTMLButtonElement).click()
    })
    expect((host.querySelector('[data-testid="image-editor-prompt-input"]') as HTMLInputElement)?.value).toBe(
      '把背景换成樱花树下',
    )
    rejectSubmit = false
    await act(async () => {
      ;(host.querySelector('[data-testid="image-editor-send"]') as HTMLButtonElement).click()
    })
    expect(submitted.at(-1)?.prompt).toContain('把背景换成樱花树下')
    expect(submitted.at(-1)?.prompt).toContain(`artifact://${sha}`)
    expect(host.querySelector('[data-testid="image-editor-prompt-input"]')).toBeNull()
  })
})
