import { useEffect, useRef, useState } from 'react'
import type { Translate } from '../locales/index.js'
import { Button } from '../ui/button.js'

export const MERMAID_PREVIEW_FRAME = '/__agnes/mermaid-preview'
export const MERMAID_SOURCE_LIMIT = 32_000

/** Authored diagrams run in an opaque, offline document, never in the conversation realm. */
type MermaidProps = {
  source: string
  theme: 'light' | 'dark'
  t: Translate
  onFailure(failed: boolean): void
}

export function MermaidFrame(props: MermaidProps) {
  const [attempt, setAttempt] = useState(0)
  return (
    <MermaidDocument
      key={`${props.theme}:${attempt}:${props.source}`}
      {...props}
      onRetry={() => setAttempt((value) => value + 1)}
    />
  )
}

function MermaidDocument({ source, theme, t, onFailure, onRetry }: MermaidProps & { onRetry(): void }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const report = useRef(onFailure)
  report.current = onFailure
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [height, setHeight] = useState(240)
  const oversized = source.length > MERMAID_SOURCE_LIMIT
  const failed = oversized || status === 'failed'

  useEffect(() => {
    const element = frame.current
    if (!element || failed || typeof ResizeObserver === 'undefined') return
    let width = element.clientWidth
    const observer = new ResizeObserver(() => {
      if (!element.clientWidth || element.clientWidth === width) return
      width = element.clientWidth
      element.contentWindow?.postMessage({ type: 'agnes-mermaid-width', width }, '*')
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [failed])

  useEffect(() => {
    report.current(oversized)
    const receive = (event: MessageEvent) => {
      if (!frame.current?.contentWindow || event.source !== frame.current.contentWindow) return
      if (event.data?.type === 'agnes-mermaid-rendered') {
        const size = event.data.height
        if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return
        clearTimeout(timer.current)
        setHeight(Math.min(640, Math.max(120, Math.ceil(size))))
        setStatus('ready')
        report.current(false)
      } else if (event.data?.type === 'agnes-mermaid-error') {
        clearTimeout(timer.current)
        setStatus('failed')
        report.current(true)
      }
    }
    window.addEventListener('message', receive)
    return () => {
      window.removeEventListener('message', receive)
      clearTimeout(timer.current)
    }
  }, [oversized])

  const load = () => {
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      setStatus('failed')
      report.current(true)
    }, 15_000)
    const element = frame.current
    element?.contentWindow?.postMessage(
      { type: 'agnes-mermaid-source', source, theme, width: element.clientWidth },
      '*',
    )
  }
  return (
    <section
      className="mermaid-preview"
      aria-label={t('markdown.diagram')}
      aria-busy={!failed && status === 'loading'}
    >
      {!failed && status === 'loading' ? <p role="status">{t('markdown.diagramLoading')}</p> : null}
      {failed ? (
        <div role="status">
          <p>{t(oversized ? 'markdown.diagramTooLarge' : 'markdown.diagramFailed')}</p>
          {!oversized ? (
            <Button appearance="ghost" size="small" onClick={onRetry}>
              {t('markdown.diagramRetry')}
            </Button>
          ) : null}
        </div>
      ) : (
        <iframe
          ref={frame}
          src={MERMAID_PREVIEW_FRAME}
          title={t('markdown.diagram')}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          loading="lazy"
          height={height}
          onLoad={load}
        />
      )}
    </section>
  )
}
