import { type ComponentType, useLayoutEffect, useRef, useState } from 'react'

type Selection = { phase: 'before' | 'after' | 'observation'; variant: 'thumb' | 'detail'; markers: boolean }
type Unavailable = 'expired' | 'revoked' | 'failed'

/** Supplied by the trusted host for one record and authorization lifetime. */
export interface DesktopEvidenceImageSource {
  /** Abort on logout or loss of scope, including while a read is pending. */
  revoked: AbortSignal
  t(key: string): string
  /** Recheck access on each read and transfer ownership of fresh masked bytes for this record. */
  read(
    selection: Readonly<Selection>,
    signal: AbortSignal,
  ): Promise<{
    bytes: Uint8Array
    mime: 'image/png' | 'image/jpeg' | 'image/webp'
    expiresAt: string
  }>
}

/** Create once per viewer. Only the component is passed to the gallery. */
export function createDesktopEvidenceImage({
  read,
  revoked,
  t,
}: DesktopEvidenceImageSource): ComponentType<Selection> {
  function ImageRequest({ phase, variant, markers }: Selection) {
    const image = useRef<HTMLImageElement>(null)
    const [state, setState] = useState<'pending' | Unavailable | { url: string; onError(): void }>('pending')

    useLayoutEffect(() => {
      const controller = new AbortController()
      let url: string | undefined
      let timer: ReturnType<typeof setTimeout> | undefined

      function dispose(reason?: Unavailable) {
        if (controller.signal.aborted) return
        revoked.removeEventListener('abort', revoke)
        controller.abort()
        clearTimeout(timer)
        image.current?.removeAttribute('src')
        if (url) URL.revokeObjectURL(url)
        if (reason) setState(reason)
      }
      function revoke() {
        dispose('revoked')
      }
      function fail() {
        dispose('failed')
      }
      function scheduleExpiry(deadline: number) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) return dispose('expired')
        timer = setTimeout(() => scheduleExpiry(deadline), Math.min(remaining, 60_000))
      }
      async function load() {
        let owned: Uint8Array | undefined
        try {
          const result = await read({ phase, variant, markers }, controller.signal)
          if (result.bytes instanceof Uint8Array) owned = result.bytes
          if (controller.signal.aborted) return
          const { bytes, mime, expiresAt } = result
          const deadline =
            typeof expiresAt === 'string' && expiresAt.length <= 128 && !/\p{C}/u.test(expiresAt)
              ? Date.parse(expiresAt)
              : NaN
          if (
            !Number.isFinite(deadline) ||
            !['image/png', 'image/jpeg', 'image/webp'].includes(mime) ||
            !(bytes instanceof Uint8Array) ||
            !bytes.byteLength ||
            bytes.byteLength > 4 * 1024 * 1024
          )
            return fail()
          if (deadline <= Date.now()) return dispose('expired')
          const blob = new Blob([new Uint8Array(bytes)], { type: mime })
          url = URL.createObjectURL(blob)
          setState({ url, onError: fail })
          scheduleExpiry(deadline)
        } catch {
          fail()
        } finally {
          owned?.fill(0)
        }
      }

      if (revoked.aborted) revoke()
      else {
        revoked.addEventListener('abort', revoke, { once: true })
        void load()
      }
      return () => dispose()
    }, [phase, variant, markers])

    if (typeof state === 'string') return <span role="status">{t(`desktop.${state}`)}</span>
    return (
      <img
        ref={image}
        src={state.url}
        alt={t(`desktop.${phase}`)}
        onError={state.onError}
        draggable={false}
        style={{ maxWidth: '100%', height: 'auto' }}
      />
    )
  }

  // A changed selection must never inherit even one render of the previous image.
  return function DesktopEvidenceImage(props) {
    return <ImageRequest key={`${props.phase}:${props.variant}:${props.markers}`} {...props} />
  }
}

// Numbers are drawn on a temporary detail copy, inside the exact unmasked
// rectangles returned by the Helper. Never infer a target from page content.
export async function annotateDesktopEvidence(bytes: Uint8Array, regions: string, signal: AbortSignal) {
  const { boxes, width, height } = JSON.parse(atob(regions.replaceAll('-', '+').replaceAll('_', '/')))
  if (
    ![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 1456) ||
    !Array.isArray(boxes) ||
    boxes.length > 200
  )
    throw Error('Unavailable')
  const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }))
  const canvas = new OffscreenCanvas(width, height)
  try {
    signal.throwIfAborted()
    const context = canvas.getContext('2d')
    if (!context) throw Error('Unavailable')
    context.drawImage(image, 0, 0, width, height)
    context.font = 'bold 10px sans-serif'
    boxes.forEach(([x, y, w, h], index) => {
      const label = String(index + 1)
      const size = Math.ceil(context.measureText(label).width) + 4
      if (
        ![x, y, w, h].every(Number.isInteger) ||
        x < 0 ||
        y < 0 ||
        x + w > width ||
        y + h > height ||
        size > w ||
        h < 12
      )
        return
      context.fillStyle = '#0033b3'
      context.fillRect(x + w - size, y, size, 12)
      context.fillStyle = 'white'
      context.fillText(label, x + w - size + 2, y + 10)
    })
    const png = await canvas.convertToBlob()
    return new Uint8Array(await png.arrayBuffer())
  } finally {
    image.close()
    canvas.width = 0
    canvas.height = 0
  }
}
