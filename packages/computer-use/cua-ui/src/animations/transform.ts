import type { VisualCue } from '@agnes/cua-contract'

export type Rect = VisualCue['bounds']
export type Point = readonly [number, number]

/** Crop and masks are in window content units. Output is local to a dedicated overlay surface. */
export interface Viewport {
  crop: Rect
  masks: readonly Rect[]
  dpiScale: number
  zoom: number
  rotation: 0 | 90 | 180 | 270
}

export function validRect(rect: Rect, allowPoint = false): boolean {
  return (
    Array.isArray(rect) &&
    rect.length === 4 &&
    Array.from(rect).every((n) => Number.isFinite(n) && Math.abs(n) <= 1e7) &&
    (allowPoint ? rect[2] >= 0 && rect[3] >= 0 : rect[2] > 0 && rect[3] > 0)
  )
}

function intersects(a: Rect, b: Rect): boolean {
  return a[0] <= b[0] + b[2] && a[0] + a[2] >= b[0] && a[1] <= b[1] + b[3] && a[1] + a[3] >= b[1]
}

/** Drop partially cropped targets instead of inventing a replacement anchor at the crop edge. */
export function transform(bounds: Rect, view: Viewport): Rect | undefined {
  if (
    !validRect(bounds, true) ||
    !validRect(view.crop) ||
    !Array.isArray(view.masks) ||
    view.masks.length > 1024 ||
    !(view.zoom > 0) ||
    !(view.dpiScale > 0) ||
    !Number.isFinite(view.zoom) ||
    !Number.isFinite(view.dpiScale)
  )
    return
  const scale = view.zoom * view.dpiScale
  const [left, top, width, height] = view.crop
  const [x, y, w, h] = [bounds[0] - left, bounds[1] - top, bounds[2], bounds[3]] as const
  if (
    x < 0 ||
    y < 0 ||
    x >= width ||
    y >= height ||
    x + w > width ||
    y + h > height ||
    !(scale > 0) ||
    Math.max(width, height) * scale > 1e7
  )
    return
  for (const mask of view.masks) if (!validRect(mask) || intersects(bounds, mask)) return
  switch (view.rotation) {
    case 0:
      return [x * scale, y * scale, w * scale, h * scale]
    case 90:
      return [(height - y - h) * scale, x * scale, h * scale, w * scale]
    case 180:
      return [(width - x - w) * scale, (height - y - h) * scale, w * scale, h * scale]
    case 270:
      return [y * scale, (width - x - w) * scale, h * scale, w * scale]
  }
}

// Include ring, pointer and stroke extents and the entire connecting segment in the privacy check.
export function safeSegment(from: Point, to: Point, view: Viewport, padding = 22) {
  const dx = Math.abs(to[0] - from[0])
  const dy = Math.abs(to[1] - from[1])
  const area: Rect = [
    Math.min(from[0], to[0]) - padding,
    Math.min(from[1], to[1]) - padding,
    dx + 2 * padding,
    dy + 2 * padding,
  ]
  return view.masks.every((mask) => {
    const projected = transform(mask, { ...view, masks: [] })
    // A partially visible mask cannot safely be ignored.
    return projected ? !intersects(projected, area) : !intersects(view.crop, mask)
  })
}
