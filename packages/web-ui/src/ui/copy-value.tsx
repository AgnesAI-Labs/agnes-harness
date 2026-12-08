import type { HTMLAttributes } from 'react'
import { useDocumentLanguage } from '../document-language.js'
import { fallbackT } from '../locales/index.js'
import { CopyButton } from './copy-button.js'

type DataAttributes = { [name: `data-${string}`]: string | number | boolean | undefined }

export type CopyableValueProps = Omit<HTMLAttributes<HTMLDivElement>, 'children'> &
  DataAttributes & {
    /** Monospace value displayed inside the well (e.g. a SHA256 digest, hash, or path). */
    value: string
    /** Exact text copied to the clipboard; defaults to `value`. */
    copyText?: string | undefined
    /** Accessible label for the copy button; defaults to the localized "Copy" label. */
    copyLabel?: string | undefined
    /** Accessible label announced after copying; defaults to the localized "Copied" label. */
    copiedLabel?: string | undefined
    /** Accessible label describing the value region. */
    label?: string | undefined
    /** Show the inline copy button (default true). */
    copyable?: boolean | undefined
  }

/**
 * Single-row or softly wrapped technical value (SHA256 digest, capability hash, file path) paired
 * with an inline right-aligned copy button. Never floats the button above the value and never
 * overflows narrow viewports.
 */
export function CopyableValue({
  value,
  copyText,
  copyLabel,
  copiedLabel,
  label,
  copyable = true,
  className,
  ...props
}: CopyableValueProps) {
  useDocumentLanguage()
  return (
    <div
      {...props}
      role="group"
      aria-label={label}
      className={['agh-copy-value', className].filter(Boolean).join(' ')}
    >
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users can focus and select long digests. */}
      <pre className="agh-copy-value-text" translate="no" tabIndex={0}>
        {value}
      </pre>
      {copyable && (
        <CopyButton
          className="agh-copy-value-btn"
          label={copyLabel ?? fallbackT('ui.copy')}
          copiedLabel={copiedLabel ?? fallbackT('ui.copied')}
          text={copyText ?? value}
        />
      )}
    </div>
  )
}
