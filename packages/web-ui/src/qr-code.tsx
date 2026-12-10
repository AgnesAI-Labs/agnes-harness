import { useMemo } from 'react'
import { fallbackT } from './locales/index.js'
import { encodeQrMatrix, qrMatrixToSvgPath } from './qr-encode.js'

export type QrCodeSvgProps = {
  payload: string
  /** Rendered pixel width and height of the square SVG (default 200). */
  size?: number | undefined
  /** Accessible title announced for the QR code image. */
  label?: string | undefined
  /** Fallback text displayed when the payload is empty, oversized (>2048 bytes), or invalid. */
  invalidLabel?: string | undefined
  className?: string | undefined
}

const QUIET_ZONE = 4

/**
 * Local zero-dependency SVG QR code component (ISO/IEC 18004, ECC Level M).
 * Never performs network fetches or executes third-party markup.
 */
export function QrCodeSvg({ payload, size = 200, label, invalidLabel, className }: QrCodeSvgProps) {
  const resolvedLabel = label ?? fallbackT('ui.qrCode')
  const resolvedInvalid = invalidLabel ?? fallbackT('ui.qrInvalid')
  const rendered = useMemo(() => {
    try {
      const matrix = encodeQrMatrix(payload)
      const total = matrix.size + QUIET_ZONE * 2
      const path = qrMatrixToSvgPath(matrix, QUIET_ZONE)
      return { ok: true as const, total, path }
    } catch {
      return { ok: false as const }
    }
  }, [payload])

  if (!rendered.ok) {
    return (
      <div role="alert" className={['agh-qr-fallback', className].filter(Boolean).join(' ')}>
        {resolvedInvalid}
      </div>
    )
  }

  return (
    <svg
      role="img"
      aria-label={resolvedLabel}
      width={size}
      height={size}
      viewBox={`0 0 ${rendered.total} ${rendered.total}`}
      shapeRendering="crispEdges"
      className={['agh-qr-svg', className].filter(Boolean).join(' ')}
    >
      <title>{resolvedLabel}</title>
      <rect width={rendered.total} height={rendered.total} fill="#ffffff" />
      <path d={rendered.path} fill="#000000" />
    </svg>
  )
}
