import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Button } from './button.js'
import { Icon } from './icon.js'
import { IconButton } from './icon-button.js'
import {
  BRUSH_SIZES,
  type CommentPin,
  clamp,
  compositeGuidePng,
  drawStrokesOnContext,
  type EditorMode,
  pct,
  RATIO_OPTIONS,
  type Stroke,
  strokeBounds,
  ZOOM_STEPS,
} from './image-editor-canvas.js'

export type ImageEditorSubmitPayload = Readonly<{
  prompt: string
  guideImageBase64?: string
  guideImageMime?: 'image/png'
}>

export type ImageEditorProps = Readonly<{
  url: string
  name: string
  sha256: string
  mime: string
  zh: boolean
  busy?: boolean
  onClose(): void
  onSubmit(payload: ImageEditorSubmitPayload): boolean | void
}>

/**
 * Right-side interactive image editor canvas:
 * - Zoomable image preview on an alpha-checkerboard stage
 * - Draggable floating dark pill toolbar hovered over the image
 * - Annotate (brush), Add Comment (numbered pins), Remove Background (1-click), Erase (mask brush),
 *   and Resize / Aspect Ratio popover (1:1, 3:4, 9:16, 4:3, 16:9)
 */
export function ImageEditor({ url, name, sha256, zh, busy = false, onClose, onSubmit }: ImageEditorProps) {
  const [mode, setMode] = useState<EditorMode>('idle')
  const [resizeOpen, setResizeOpen] = useState(false)
  const [zoom, setZoom] = useState<number | 'fit'>('fit')
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | undefined>()
  const [brushSize, setBrushSize] = useState<number>(BRUSH_SIZES[1].value)
  const [strokes, setStrokes] = useState<Stroke[]>([])
  const [note, setNote] = useState('')
  const [pins, setPins] = useState<CommentPin[]>([])
  const [activePinId, setActivePinId] = useState<string | undefined>()
  const [dockPos, setDockPos] = useState<{ x: number; y: number } | undefined>()
  const [dragging, setDragging] = useState(false)

  const stageRef = useRef<HTMLDivElement>(null)
  const canvasWrapRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const overlayRef = useRef<HTMLCanvasElement>(null)
  const exportCanvasRef = useRef<HTMLCanvasElement>(null)
  const downloadLinkRef = useRef<HTMLAnchorElement>(null)
  const dockRef = useRef<HTMLDivElement>(null)
  const drawingRef = useRef(false)
  const dragOriginRef = useRef<{
    pointerX: number
    pointerY: number
    dockX: number
    dockY: number
  } | null>(null)

  // Reset annotations only when switching to a different image artifact (`sha256`), not when an
  // equivalent `blob:` URL lease is refreshed for the same artifact.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset once per sha256 artifact identity.
  useEffect(() => {
    setMode('idle')
    setResizeOpen(false)
    setZoom('fit')
    setNaturalSize(undefined)
    setStrokes([])
    setNote('')
    setPins([])
    setActivePinId(undefined)
  }, [sha256])

  const redrawOverlay = useCallback(() => {
    const canvas = overlayRef.current
    const wrap = canvasWrapRef.current
    if (!canvas || !wrap) return
    const rect = wrap.getBoundingClientRect()
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(1, Math.round(rect.width))
    const h = Math.max(1, Math.round(rect.height))
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)
    if (strokes.length > 0) drawStrokesOnContext(ctx, w, h, strokes)
  }, [strokes])

  // biome-ignore lint/correctness/useExhaustiveDependencies: zoom and naturalSize resize the wrapper, requiring canvas redraw.
  useEffect(() => {
    redrawOverlay()
  }, [redrawOverlay, zoom, naturalSize])

  useEffect(() => {
    const wrap = canvasWrapRef.current
    if (!wrap || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => redrawOverlay())
    ro.observe(wrap)
    return () => ro.disconnect()
  }, [redrawOverlay])

  // Keep dragged dock clamped inside stage when either stage or dock dimensions change (including mode switches).
  useEffect(() => {
    const stage = stageRef.current
    const dock = dockRef.current
    if (!stage || typeof ResizeObserver === 'undefined') return
    const reclamp = () => {
      setDockPos((prev) => {
        if (!prev || !dockRef.current) return prev
        const s = stage.getBoundingClientRect()
        const d = dockRef.current.getBoundingClientRect()
        return {
          x: clamp(prev.x, 8, Math.max(8, s.width - d.width - 8)),
          y: clamp(prev.y, 8, Math.max(8, s.height - d.height - 8)),
        }
      })
    }
    const ro = new ResizeObserver(reclamp)
    ro.observe(stage)
    if (dock) ro.observe(dock)
    return () => ro.disconnect()
  }, [])

  const artifactUri = `artifact://${sha256}`

  const resetMode = () => {
    setMode('idle')
    setResizeOpen(false)
    setStrokes([])
    setNote('')
    setPins([])
    setActivePinId(undefined)
  }

  const handleDownload = () => {
    downloadLinkRef.current?.click()
  }

  const stepZoom = (delta: -1 | 1) => {
    const img = imgRef.current
    if (!img?.naturalWidth) return
    const base =
      zoom === 'fit' ? Math.round((img.getBoundingClientRect().width * 100) / img.naturalWidth) : zoom
    const next =
      delta === 1 ? ZOOM_STEPS.find((step) => step > base) : ZOOM_STEPS.findLast((step) => step < base)
    if (next !== undefined) setZoom(next)
  }

  const handleDragStart = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const stage = stageRef.current
    const dock = dockRef.current
    if (!stage || !dock) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    const s = stage.getBoundingClientRect()
    const d = dock.getBoundingClientRect()
    dragOriginRef.current = {
      pointerX: event.clientX,
      pointerY: event.clientY,
      dockX: d.left - s.left,
      dockY: d.top - s.top,
    }
    setDragging(true)
  }

  const handleDragMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const origin = dragOriginRef.current
    const stage = stageRef.current
    const dock = dockRef.current
    if (!origin || !stage || !dock) return
    const s = stage.getBoundingClientRect()
    const d = dock.getBoundingClientRect()
    const nextX = clamp(
      origin.dockX + (event.clientX - origin.pointerX),
      8,
      Math.max(8, s.width - d.width - 8),
    )
    const nextY = clamp(
      origin.dockY + (event.clientY - origin.pointerY),
      8,
      Math.max(8, s.height - d.height - 8),
    )
    setDockPos({ x: nextX, y: nextY })
  }

  const handleDragEnd = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!dragOriginRef.current) return
    dragOriginRef.current = null
    setDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const pointFromEvent = (event: ReactPointerEvent<HTMLElement>): [number, number] | undefined => {
    const imgRect = imgRef.current?.getBoundingClientRect()
    const rect =
      imgRect && imgRect.width > 0 && imgRect.height > 0
        ? imgRect
        : canvasWrapRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0 || rect.height <= 0) return undefined
    return [
      clamp((event.clientX - rect.left) / rect.width, 0, 1),
      clamp((event.clientY - rect.top) / rect.height, 0, 1),
    ]
  }

  const handleCanvasPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (resizeOpen) setResizeOpen(false)
    if (mode === 'annotate' || mode === 'erase') {
      const pt = pointFromEvent(event)
      if (!pt) return
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      drawingRef.current = true
      setStrokes((prev) => [...prev, { kind: mode, width: brushSize, points: [pt] }])
    } else if (mode === 'comment') {
      const pt = pointFromEvent(event)
      if (!pt) return
      const id = crypto.randomUUID()
      setPins((prev) => [
        ...prev.filter((p) => p.text.trim().length > 0),
        { id, x: pt[0], y: pt[1], text: '' },
      ])
      setActivePinId(id)
    }
  }

  const handleCanvasPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || (mode !== 'annotate' && mode !== 'erase')) return
    const pt = pointFromEvent(event)
    if (!pt) return
    setStrokes((prev) => {
      const last = prev.at(-1)
      if (!last) return prev
      return [...prev.slice(0, -1), { ...last, points: [...last.points, pt] }]
    })
  }

  const handleCanvasPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return
    drawingRef.current = false
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const validPins = useMemo(() => pins.filter((pin) => pin.text.trim().length > 0), [pins])

  const submitRemoveBackground = () => {
    if (busy) return
    setResizeOpen(false)
    onSubmit({
      prompt: zh
        ? `移除此图像的背景，保持所有前景主体不变且完整，边缘干净平滑，将背景设为透明。（基于原图 ${artifactUri}）`
        : `Remove the background from this image, keeping all foreground subjects intact with clean, smooth edges on a transparent background. (Source image: ${artifactUri})`,
    })
  }

  const submitResize = (ratio: string) => {
    if (busy) return
    setResizeOpen(false)
    onSubmit({
      prompt: zh
        ? `将此图像的宽高比设为 ${ratio}，保持主体外观与风格一致，构图自然完整。（基于原图 ${artifactUri}，请使用 aspectRatio="${ratio}"）`
        : `Set this image's aspect ratio to ${ratio}, preserving the subject and style with balanced composition. (Source image: ${artifactUri}, use aspectRatio="${ratio}")`,
    })
  }

  const canSendMode =
    !busy &&
    (mode === 'comment'
      ? validPins.length > 0
      : mode === 'annotate'
        ? strokes.length > 0 || note.trim().length > 0
        : mode === 'erase'
          ? strokes.length > 0
          : false)

  const submitCurrentMode = () => {
    if (!canSendMode) return
    if (mode === 'comment') {
      const guideImageBase64 = compositeGuidePng(exportCanvasRef.current, imgRef.current, [], validPins)
      const lines = validPins.map((pin, i) =>
        zh
          ? `${i + 1}. 位置（左 ${pct(pin.x)}，上 ${pct(pin.y)}）：${pin.text.trim()}`
          : `${i + 1}. Position (left ${pct(pin.x)}, top ${pct(pin.y)}): ${pin.text.trim()}`,
      )
      const guideNote = guideImageBase64
        ? zh
          ? '（附带带编号标记的参考图仅用于定位，生成结果不要保留数字标记）'
          : ' (the attached numbered guide is for localization only—do not draw pin numbers in the output)'
        : ''
      const prompt = zh
        ? `请基于原图（${artifactUri}）按以下图像位置评论进行修改，保持其余未提及区域不变${guideNote}：\n${lines.join('\n')}`
        : `Edit the original image (${artifactUri}) according to the pinned comments below while keeping other areas unchanged${guideNote}:\n${lines.join('\n')}`
      const accepted = onSubmit({
        prompt,
        ...(guideImageBase64 ? { guideImageBase64, guideImageMime: 'image/png' as const } : {}),
      })
      if (accepted !== false) resetMode()
      return
    }
    if (mode === 'annotate') {
      const guideImageBase64 =
        strokes.length > 0
          ? compositeGuidePng(exportCanvasRef.current, imgRef.current, strokes, [])
          : undefined
      const bounds = strokeBounds(strokes)
      const regionText = bounds
        ? zh
          ? `（标注区域约在 左 ${pct(bounds.x1)}–${pct(bounds.x2)}，上 ${pct(bounds.y1)}–${pct(bounds.y2)}）`
          : ` (annotated region approx. left ${pct(bounds.x1)}–${pct(bounds.x2)}, top ${pct(bounds.y1)}–${pct(bounds.y2)})`
        : ''
      const guideNote = guideImageBase64
        ? zh
          ? '（附带带涂抹标注的参考图仅用于指示修改区域，生成结果不要保留标注笔迹）'
          : ' (the attached highlighted guide is for localization only—do not keep brush marks in the output)'
        : ''
      const instruction = note.trim()
      const prompt = zh
        ? `请基于原图（${artifactUri}）针对标注区域${regionText}进行修改，其余部分保持不变${guideNote}。修改要求：${instruction || '优化并完善标注区域。'}`
        : `Edit the original image (${artifactUri}) in the annotated region${regionText}, keeping everything else unchanged${guideNote}. Request: ${instruction || 'Refine the annotated area.'}`
      const accepted = onSubmit({
        prompt,
        ...(guideImageBase64 ? { guideImageBase64, guideImageMime: 'image/png' as const } : {}),
      })
      if (accepted !== false) resetMode()
      return
    }
    if (mode === 'erase') {
      const guideImageBase64 = compositeGuidePng(exportCanvasRef.current, imgRef.current, strokes, [])
      const bounds = strokeBounds(strokes)
      const regionText = bounds
        ? zh
          ? `（涂抹区域约在 左 ${pct(bounds.x1)}–${pct(bounds.x2)}，上 ${pct(bounds.y1)}–${pct(bounds.y2)}）`
          : ` (masked region approx. left ${pct(bounds.x1)}–${pct(bounds.x2)}, top ${pct(bounds.y1)}–${pct(bounds.y2)})`
        : ''
      const guideNote = guideImageBase64
        ? zh
          ? '（附带涂抹参考图仅用于定位，不要保留涂抹笔迹）'
          : ' (the attached mask guide is for localization only—do not keep mask strokes)'
        : ''
      const extra = note.trim()
      const prompt = zh
        ? `请基于原图（${artifactUri}）擦除涂抹区域${regionText}内的对象并自然无缝补全背景，其余部分保持完全不变${guideNote}。${extra ? `补充说明：${extra}` : ''}`
        : `Erase the painted region${regionText} from the original image (${artifactUri}) and seamlessly reconstruct the background while keeping everything else unchanged${guideNote}.${extra ? ` Note: ${extra}` : ''}`
      const accepted = onSubmit({
        prompt,
        ...(guideImageBase64 ? { guideImageBase64, guideImageMime: 'image/png' as const } : {}),
      })
      if (accepted !== false) resetMode()
    }
  }

  // Size the wrapper itself on zoom so <img>, <canvas>, and comment pins share an identical 1:1 box.
  const wrapZoomStyle =
    zoom === 'fit'
      ? undefined
      : { width: naturalSize ? Math.max(1, Math.round((naturalSize.w * zoom) / 100)) : `${zoom}%` }

  const ratioOpenDown = (dockPos?.y ?? 9999) < 220

  return (
    <section
      className="agnes-image-editor"
      data-testid="image-editor"
      data-mode={mode}
      aria-label={zh ? '图像编辑' : 'Image editor'}
    >
      <canvas ref={exportCanvasRef} hidden />
      <a ref={downloadLinkRef} href={url} download={name || 'image.png'} rel="noopener" hidden>
        {name}
      </a>
      <header className="agnes-image-editor-header">
        <div className="agnes-image-editor-title">
          <Icon name="sparkles" size={16} />
          <span>{zh ? '图像' : 'Image'}</span>
          <span className="agnes-image-editor-filename" title={name}>
            {name}
          </span>
        </div>
        <div className="agnes-image-editor-controls">
          <IconButton
            name="minus"
            label={zh ? '缩小' : 'Zoom out'}
            disabled={zoom === ZOOM_STEPS[0]}
            onClick={() => stepZoom(-1)}
          />
          <Button
            appearance="ghost"
            size="small"
            className="agnes-image-editor-zoom-btn"
            data-testid="image-editor-zoom"
            onClick={() => setZoom((z) => (z === 'fit' ? 100 : 'fit'))}
          >
            {zoom === 'fit' ? (zh ? '适应' : 'Fit') : `${zoom}%`}
          </Button>
          <IconButton
            name="plus"
            label={zh ? '放大' : 'Zoom in'}
            disabled={zoom === ZOOM_STEPS.at(-1)}
            onClick={() => stepZoom(1)}
          />
          <IconButton name="download" label={zh ? '下载原图' : 'Download'} onClick={handleDownload} />
          <IconButton
            name="x"
            label={zh ? '关闭图像编辑' : 'Close image editor'}
            data-testid="image-editor-close"
            onClick={onClose}
          />
        </div>
      </header>

      <div
        ref={stageRef}
        className="agnes-image-editor-stage"
        data-testid="image-editor-stage"
        onPointerDown={(event) => {
          if (resizeOpen && !dockRef.current?.contains(event.target as Node)) setResizeOpen(false)
        }}
      >
        <div className="agnes-image-editor-scroll">
          <div
            ref={canvasWrapRef}
            className="agnes-image-editor-canvas-wrap"
            data-interactive={mode !== 'idle'}
            data-zoomed={zoom !== 'fit'}
            style={wrapZoomStyle}
          >
            <img
              ref={imgRef}
              className="agnes-image-editor-img"
              src={url}
              alt={name}
              draggable={false}
              onLoad={(event) => {
                const el = event.currentTarget
                if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                  setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight })
                }
                redrawOverlay()
              }}
            />
            <canvas
              ref={overlayRef}
              className="agnes-image-editor-overlay"
              data-testid="image-editor-canvas"
              data-cursor={mode}
              onPointerDown={handleCanvasPointerDown}
              onPointerMove={handleCanvasPointerMove}
              onPointerUp={handleCanvasPointerUp}
              onPointerCancel={handleCanvasPointerUp}
            />
            {mode === 'comment' &&
              pins.map((pin, idx) => {
                const isActive = activePinId === pin.id
                const openLeft = pin.x > 0.55
                const openAbove = pin.y > 0.68
                return (
                  <div
                    key={pin.id}
                    className="agnes-image-editor-pin-anchor"
                    data-active={isActive}
                    style={{ left: `${pin.x * 100}%`, top: `${pin.y * 100}%` }}
                  >
                    <button
                      type="button"
                      className="agnes-image-editor-pin"
                      data-testid={`image-editor-pin-${idx + 1}`}
                      data-active={isActive}
                      onClick={(event) => {
                        event.stopPropagation()
                        setActivePinId(isActive ? undefined : pin.id)
                      }}
                      title={pin.text || (zh ? '点击编辑评论' : 'Click to edit comment')}
                    >
                      {idx + 1}
                    </button>
                    {isActive && (
                      <div
                        className="agnes-image-editor-pin-popover"
                        data-align-x={openLeft ? 'left' : 'right'}
                        data-align-y={openAbove ? 'top' : 'bottom'}
                      >
                        <input
                          type="text"
                          ref={(el) => {
                            if (el && document.activeElement !== el) el.focus({ preventScroll: true })
                          }}
                          className="agnes-image-editor-pin-input"
                          data-testid={`image-editor-pin-input-${idx + 1}`}
                          placeholder={zh ? '输入此处的修改意见…' : 'Describe the edit here…'}
                          value={pin.text}
                          onChange={(event) => {
                            const value = event.target.value
                            setPins((prev) => prev.map((p) => (p.id === pin.id ? { ...p, text: value } : p)))
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault()
                              setActivePinId(undefined)
                            } else if (event.key === 'Escape') {
                              event.preventDefault()
                              event.stopPropagation()
                              if (!pin.text.trim()) {
                                setPins((prev) => prev.filter((p) => p.id !== pin.id))
                              }
                              setActivePinId(undefined)
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="agnes-image-editor-pin-action"
                          aria-label={zh ? '完成' : 'Done'}
                          onClick={() => setActivePinId(undefined)}
                        >
                          <Icon name="check" size={16} />
                        </button>
                        <button
                          type="button"
                          className="agnes-image-editor-pin-action"
                          aria-label={zh ? '删除评论' : 'Delete comment'}
                          onClick={() => {
                            setPins((prev) => prev.filter((p) => p.id !== pin.id))
                            setActivePinId(undefined)
                          }}
                        >
                          <Icon name="trash-2" size={16} />
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
          </div>
        </div>

        <div
          ref={dockRef}
          className="agnes-image-editor-dock"
          data-testid="image-editor-toolbar"
          data-dragging={dragging}
          style={
            dockPos
              ? {
                  left: `${dockPos.x}px`,
                  top: `${dockPos.y}px`,
                  bottom: 'auto',
                  transform: 'none',
                }
              : undefined
          }
        >
          <button
            type="button"
            className="agnes-image-editor-grip"
            data-testid="image-editor-drag-handle"
            aria-label={zh ? '拖动工具栏' : 'Drag toolbar'}
            title={zh ? '拖动工具栏' : 'Drag toolbar'}
            onPointerDown={handleDragStart}
            onPointerMove={handleDragMove}
            onPointerUp={handleDragEnd}
            onPointerCancel={handleDragEnd}
          >
            <Icon name="grip-vertical" size={16} />
          </button>

          {mode === 'idle' && (
            <>
              <button
                type="button"
                className="agnes-image-editor-tool"
                data-testid="image-editor-tool-annotate"
                disabled={busy}
                onClick={() => {
                  setResizeOpen(false)
                  setMode('annotate')
                }}
              >
                <Icon name="pencil" size={16} />
                <span>{zh ? '标注' : 'Annotate'}</span>
              </button>
              <button
                type="button"
                className="agnes-image-editor-tool"
                data-testid="image-editor-tool-comment"
                disabled={busy}
                onClick={() => {
                  setResizeOpen(false)
                  setMode('comment')
                }}
              >
                <Icon name="message-square" size={16} />
                <span>{zh ? '添加评论' : 'Comment'}</span>
              </button>
              <button
                type="button"
                className="agnes-image-editor-tool"
                data-testid="image-editor-tool-remove-bg"
                disabled={busy}
                onClick={submitRemoveBackground}
              >
                <Icon name="sparkles" size={16} />
                <span>{zh ? '移除背景' : 'Remove BG'}</span>
              </button>
              <button
                type="button"
                className="agnes-image-editor-tool"
                data-testid="image-editor-tool-erase"
                disabled={busy}
                onClick={() => {
                  setResizeOpen(false)
                  setMode('erase')
                }}
              >
                <Icon name="trash-2" size={16} />
                <span>{zh ? '擦除' : 'Erase'}</span>
              </button>
              <div className="agnes-image-editor-resize-wrap">
                <button
                  type="button"
                  className="agnes-image-editor-tool"
                  data-testid="image-editor-tool-resize"
                  data-active={resizeOpen}
                  disabled={busy}
                  onClick={() => setResizeOpen((open) => !open)}
                >
                  <Icon name="maximize-2" size={16} />
                  <span>{zh ? '调整大小' : 'Resize'}</span>
                </button>
                {resizeOpen && (
                  <div
                    className="agnes-image-editor-ratio-menu"
                    data-testid="image-editor-ratio-menu"
                    data-direction={ratioOpenDown ? 'down' : 'up'}
                    role="menu"
                  >
                    {RATIO_OPTIONS.map((opt) => (
                      <button
                        key={opt.ratio}
                        type="button"
                        role="menuitem"
                        className="agnes-image-editor-ratio-item"
                        data-testid={`image-editor-ratio-${opt.ratio}`}
                        onClick={() => submitResize(opt.ratio)}
                      >
                        <span>{zh ? opt.labelZh : opt.labelEn}</span>
                        <span className="agnes-image-editor-ratio-code">{opt.ratio}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {mode === 'comment' && (
            <>
              <span className="agnes-image-editor-hint">
                {validPins.length > 0
                  ? zh
                    ? `已添加 ${validPins.length} 条评论`
                    : `${validPins.length} comment${validPins.length > 1 ? 's' : ''}`
                  : zh
                    ? '点击图像以添加评论'
                    : 'Click image to add comment'}
              </span>
              <button
                type="button"
                className="agnes-image-editor-send"
                data-testid="image-editor-send"
                disabled={!canSendMode}
                onClick={submitCurrentMode}
              >
                {zh ? '发送' : 'Send'}
              </button>
              <button
                type="button"
                className="agnes-image-editor-tool-icon"
                data-testid="image-editor-mode-cancel"
                aria-label={zh ? '退出评论模式' : 'Exit comment mode'}
                onClick={resetMode}
              >
                <Icon name="x" size={16} />
              </button>
            </>
          )}

          {(mode === 'annotate' || mode === 'erase') && (
            <>
              <div
                className="agnes-image-editor-brush-group"
                role="group"
                aria-label={zh ? '画笔粗细' : 'Brush size'}
              >
                {BRUSH_SIZES.map((b) => (
                  <button
                    key={b.value}
                    type="button"
                    className="agnes-image-editor-brush-btn"
                    data-active={brushSize === b.value}
                    onClick={() => setBrushSize(b.value)}
                  >
                    {zh ? b.labelZh : b.labelEn}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="agnes-image-editor-tool-icon"
                aria-label={zh ? '撤销上一笔' : 'Undo stroke'}
                title={zh ? '撤销上一笔' : 'Undo'}
                disabled={strokes.length === 0}
                onClick={() => setStrokes((prev) => prev.slice(0, -1))}
              >
                <Icon name="arrow-left" size={16} />
              </button>
              <input
                type="text"
                className="agnes-image-editor-dock-input"
                data-testid="image-editor-prompt-input"
                placeholder={
                  mode === 'annotate'
                    ? zh
                      ? '描述对标注区域的修改…'
                      : 'Describe edit for marked area…'
                    : zh
                      ? '可选：补充擦除说明…'
                      : 'Optional erase note…'
                }
                value={note}
                onChange={(event) => setNote(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && canSendMode) {
                    event.preventDefault()
                    submitCurrentMode()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    event.currentTarget.blur()
                  }
                }}
              />
              <button
                type="button"
                className="agnes-image-editor-send"
                data-testid="image-editor-send"
                disabled={!canSendMode}
                onClick={submitCurrentMode}
              >
                {zh ? '发送' : 'Send'}
              </button>
              <button
                type="button"
                className="agnes-image-editor-tool-icon"
                data-testid="image-editor-mode-cancel"
                aria-label={zh ? '取消' : 'Cancel'}
                onClick={resetMode}
              >
                <Icon name="x" size={16} />
              </button>
            </>
          )}
        </div>
      </div>
    </section>
  )
}
