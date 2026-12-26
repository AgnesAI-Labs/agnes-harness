import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'

const TOKENS =
  /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*|#[^\n]*|\b(?:const|let|var|function|return|import|export|from|class|if|else|true|false|null|def|for|while|async|await)\b|\b\d+(?:\.\d+)?\b)/g

function tokens(line: string): ReactNode[] {
  let offset = 0
  return line.split(TOKENS).map((token) => {
    const position = offset
    offset += token.length
    const tone = /^(?:\/\/|#)/.test(token)
      ? 'comment'
      : /^["']/.test(token)
        ? 'string'
        : /^\d/.test(token)
          ? 'number'
          : /^\w+$/.test(token)
            ? 'keyword'
            : undefined
    return tone ? (
      <span key={position} className={`workbench-code-${tone}`}>
        {token}
      </span>
    ) : (
      token
    )
  })
}

type Source = { text: string; starts: readonly number[]; wrap: boolean }

// Bound the text exposed by each accessibility node without inserting breaks into the source.
const LINES_PER_BLOCK = 3072

function PlainSource({ text, starts, wrap }: Source) {
  const source = useRef<HTMLSpanElement>(null)
  const probe = useRef<HTMLSpanElement>(null)
  const content = useMemo(() => {
    const blocks = []
    for (let line = 0; line < starts.length; line += LINES_PER_BLOCK) {
      const start = starts[line]
      if (start === text.length) break
      blocks.push(<span key={start}>{text.slice(start, starts[line + LINES_PER_BLOCK])}</span>)
    }
    return (
      <span className="workbench-code-text" ref={source}>
        {blocks}
        {/* Keep the last newline in the browser's selection as well as in the DOM. */}
        {text.endsWith('\n') && <br aria-hidden="true" />}
      </span>
    )
  }, [text, starts])
  const [numbers, setNumbers] = useState(() =>
    starts.slice(0, 32).map((_, index) => ({ line: index + 1, top: `${index}lh` })),
  )
  useEffect(() => {
    const body = source.current
    const pre = body?.closest('pre')
    const ruler = probe.current
    if (!body || !pre || !ruler) return
    const blocks = body.querySelectorAll('span')
    let frame = 0
    const update = () => {
      frame = 0
      const bounds = body.getBoundingClientRect()
      // A distant marker loses fractional pixels after a jump; the ruler stays in the viewport.
      const row = ruler.getBoundingClientRect().height
      if (!row || !bounds.height) return
      const wrapped = wrap && bounds.height > row * starts.length + 1
      const height = wrapped ? row : bounds.height / starts.length
      const top = pre.getBoundingClientRect().top - bounds.top
      const bottom = top + pre.clientHeight + height
      let first = Math.max(0, Math.floor(top / height) - 1)
      let lineTop = (index: number) => index * height
      // Only actual soft wraps need layout probes. Seek the viewport, not every preceding line.
      if (wrapped) {
        const range = document.createRange()
        lineTop = (index) => {
          const offset = starts[index] ?? 0
          if (!offset) return 0
          if (offset === text.length) return bounds.height - height
          const block = Math.floor(index / LINES_PER_BLOCK)
          const node = blocks.item(block).firstChild as Text
          const local = offset - (starts[block * LINES_PER_BLOCK] ?? 0)
          // On an empty CRLF line the CR can resolve to the preceding line's box.
          const start = text.startsWith('\r\n', offset) ? local + 1 : local
          range.setStart(node, start)
          range.setEnd(node, start + 1)
          const rect = range.getBoundingClientRect()
          return Math.floor((rect.top + rect.height / 2 - bounds.top) / height) * height
        }
        let end = starts.length
        first = 0
        while (first + 1 < end) {
          const mid = Math.floor((first + end) / 2)
          if (lineTop(mid) <= top) first = mid
          else end = mid
        }
      }
      const visible: typeof numbers = []
      for (let i = first; i < starts.length && visible.length < 200; i++) {
        const y = lineTop(i)
        if (y > bottom) break
        visible.push({ line: i + 1, top: `${y}px` })
      }
      if (visible.length) setNumbers(visible)
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    update()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule)
    observer?.observe(pre)
    observer?.observe(body)
    pre.addEventListener('scroll', schedule)
    return () => {
      pre.removeEventListener('scroll', schedule)
      observer?.disconnect()
      if (frame) cancelAnimationFrame(frame)
    }
  }, [starts, text, wrap])
  return (
    <code className="workbench-code-plain">
      <span className="workbench-code-gutter" aria-hidden="true">
        <span className="workbench-code-ruler" ref={probe} />
        {numbers.map(({ line, top }) => (
          <span
            key={line}
            data-line={line}
            ref={(element) => {
              if (element) element.style.top = top
            }}
          />
        ))}
      </span>
      {content}
    </code>
  )
}

export function Highlight({ path, text, starts, size, wrap }: Source & { path: string; size: number }) {
  if (starts.length > 2048 || Math.max(size, text.length) > 65536) {
    return <PlainSource key={starts.length} text={text} starts={starts} wrap={wrap} />
  }
  const supported = /\.(?:[cm]?[jt]sx?|json|css|html?|py|sh|md|ya?ml)$/i.test(path)
  return (
    <code>
      {starts.map((start, index) => {
        const next = starts[index + 1]
        const line = text.slice(start, next === undefined ? text.length : next - 1)
        return (
          <span key={start} className="workbench-code-line">
            <span className="workbench-code-text">
              {supported ? tokens(line) : line}
              {next === undefined ? '' : '\n'}
            </span>
          </span>
        )
      })}
    </code>
  )
}
