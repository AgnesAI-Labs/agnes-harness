export type EditorMode = 'idle' | 'annotate' | 'comment' | 'erase'

export type Stroke = Readonly<{
  kind: 'annotate' | 'erase'
  width: number
  points: readonly (readonly [number, number])[]
}>

export type CommentPin = Readonly<{
  id: string
  x: number
  y: number
  text: string
}>

export type RatioOption = Readonly<{
  ratio: string
  labelZh: string
  labelEn: string
}>

export const RATIO_OPTIONS: readonly RatioOption[] = [
  { ratio: '1:1', labelZh: '正方形', labelEn: 'Square' },
  { ratio: '3:4', labelZh: '竖向', labelEn: 'Portrait' },
  { ratio: '9:16', labelZh: '故事模式', labelEn: 'Story' },
  { ratio: '4:3', labelZh: '横向', labelEn: 'Landscape' },
  { ratio: '16:9', labelZh: '宽屏', labelEn: 'Widescreen' },
]

export const ZOOM_STEPS = [1, 2, 5, 10, 15, 20, 25, 33, 50, 75, 100, 125, 150, 200] as const

export const BRUSH_SIZES = [
  { value: 0.014, labelZh: '细', labelEn: 'S' },
  { value: 0.028, labelZh: '中', labelEn: 'M' },
  { value: 0.052, labelZh: '粗', labelEn: 'L' },
] as const

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

export function pct(v: number): string {
  return `${Math.round(clamp(v, 0, 1) * 100)}%`
}

export function strokeBounds(
  strokes: readonly Stroke[],
): { x1: number; y1: number; x2: number; y2: number } | undefined {
  let x1 = 1
  let y1 = 1
  let x2 = 0
  let y2 = 0
  let count = 0
  for (const stroke of strokes) {
    for (const [x, y] of stroke.points) {
      count += 1
      if (x < x1) x1 = x
      if (y < y1) y1 = y
      if (x > x2) x2 = x
      if (y > y2) y2 = y
    }
  }
  if (count === 0) return undefined
  return { x1, y1, x2, y2 }
}

export function drawStrokesOnContext(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  strokes: readonly Stroke[],
): void {
  const scale = Math.max(width, height)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const stroke of strokes) {
    const first = stroke.points[0]
    if (!first) continue
    ctx.save()
    ctx.lineWidth = Math.max(3, stroke.width * scale)
    ctx.strokeStyle = stroke.kind === 'erase' ? 'rgba(255, 77, 109, 0.58)' : 'rgba(249, 115, 22, 0.72)'
    ctx.beginPath()
    ctx.moveTo(first[0] * width, first[1] * height)
    if (stroke.points.length === 1) {
      ctx.lineTo(first[0] * width + 0.1, first[1] * height + 0.1)
    } else {
      for (let i = 1; i < stroke.points.length; i++) {
        const pt = stroke.points[i]
        if (pt) ctx.lineTo(pt[0] * width, pt[1] * height)
      }
    }
    ctx.stroke()
    ctx.restore()
  }
}

export function drawPinsOnContext(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  pins: readonly CommentPin[],
): void {
  const radius = Math.max(13, Math.round(Math.min(width, height) * 0.022))
  ctx.save()
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = `700 ${Math.round(radius * 1.05)}px sans-serif`
  pins.forEach((pin, idx) => {
    const cx = pin.x * width
    const cy = pin.y * height
    ctx.beginPath()
    ctx.arc(cx, cy, radius, 0, Math.PI * 2)
    ctx.fillStyle = '#111827'
    ctx.fill()
    ctx.lineWidth = 2.5
    ctx.strokeStyle = '#ffffff'
    ctx.stroke()
    ctx.fillStyle = '#ffffff'
    ctx.fillText(String(idx + 1), cx, cy + 0.5)
  })
  ctx.restore()
}

export function compositeGuidePng(
  canvas: HTMLCanvasElement | null,
  img: HTMLImageElement | null,
  strokes: readonly Stroke[],
  pins: readonly CommentPin[],
): string | undefined {
  if (!canvas || !img || !img.naturalWidth || !img.naturalHeight) return undefined
  try {
    const maxDim = 1024
    const ratio = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight))
    const w = Math.max(1, Math.round(img.naturalWidth * ratio))
    const h = Math.max(1, Math.round(img.naturalHeight * ratio))
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined
    ctx.clearRect(0, 0, w, h)
    ctx.drawImage(img, 0, 0, w, h)
    if (strokes.length > 0) drawStrokesOnContext(ctx, w, h, strokes)
    if (pins.length > 0) drawPinsOnContext(ctx, w, h, pins)
    const dataUrl = canvas.toDataURL('image/png')
    const comma = dataUrl.indexOf(',')
    return comma >= 0 ? dataUrl.slice(comma + 1) : undefined
  } catch {
    return undefined
  }
}
