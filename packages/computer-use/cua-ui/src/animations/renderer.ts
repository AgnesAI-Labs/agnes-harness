import type { Point, Rect } from './transform.js'

export type Marker =
  | { kind: 'border'; bounds: Rect }
  | { kind: 'click'; at: Point; radius: number }
  | { kind: 'pointer'; at: Point }
  | { kind: 'drag'; points: readonly Point[] }

export interface Frame {
  marker: Marker
  opacity: number
  /** A native surface must arm its own watchdog even when the sender disconnects. */
  remainingMs: number
}
export interface Renderer {
  draw(frame: Frame): void
  clear(): void
  dispose?(): void
}

/** Dedicated transparent layer only. Never read or modify the underlying screenshot. */
export function canvasRenderer(
  ctx: CanvasRenderingContext2D,
  colors: { contrast: string; accent: string },
): Renderer {
  const clear = () => {
    ctx.save()
    try {
      ctx.resetTransform()
      ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height)
    } finally {
      ctx.restore()
    }
  }
  return {
    clear,
    draw({ marker, opacity }) {
      clear()
      ctx.save()
      try {
        ctx.resetTransform()
        ctx.globalAlpha = opacity
        ctx.lineJoin = 'round'
        ctx.lineCap = 'round'
        ctx.beginPath()
        switch (marker.kind) {
          case 'border':
            ctx.rect(...marker.bounds)
            break
          case 'click':
            ctx.arc(...marker.at, marker.radius, 0, 2 * Math.PI)
            break
          case 'pointer': {
            const [x, y] = marker.at
            ctx.moveTo(x, y)
            ctx.lineTo(x + 1, y + 16)
            ctx.lineTo(x + 6, y + 11)
            ctx.lineTo(x + 13, y + 11)
            ctx.closePath()
            ctx.fillStyle = colors.contrast
            ctx.fill()
            break
          }
          case 'drag':
            marker.points.forEach(([x, y], i) => {
              if (i === 0) ctx.moveTo(x, y)
              else ctx.lineTo(x, y)
            })
            break
        }
        ctx.lineWidth = 4
        ctx.strokeStyle = colors.contrast
        ctx.stroke()
        ctx.lineWidth = 2
        ctx.strokeStyle = colors.accent
        ctx.stroke()
      } finally {
        ctx.restore()
      }
    },
  }
}
