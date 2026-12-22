import type { Colour } from '../ansi.js'
import { type Component, escapeControl, padLine, wrapText } from '../component.js'
import type { Tone } from '../palette.js'
import type { ThemedAnsi, TuiTheme } from '../theme.js'
import { clearHeight, trackHeight } from './message-height.js'

function wrapMessage(text: string, width: number, ansi: ThemedAnsi) {
  width = Math.max(1, Math.trunc(width))
  const raw = width < 3 || ansi.raw
  const inset = width >= 8 ? 1 : 0
  const bodyWidth = raw ? width : width - inset * 2 - 2
  return { lines: wrapText(text, bodyWidth), bodyWidth, raw, inset }
}

/** A quiet full-width surface whose brand-colour left edge runs down every wrapped row. */
export class UserMessage implements Component {
  private readonly text: string

  constructor(
    text: string,
    private readonly ansi: ThemedAnsi,
    private readonly theme: TuiTheme,
    private readonly accent: Tone | Colour = 'accent',
  ) {
    this.text = escapeControl(text)
    if (new.target === UserMessage && this.render === renderMessage)
      trackHeight(this, ansi, (width) => wrapMessage(this.text, width, ansi).lines.length)
  }

  invalidate(): void {
    clearHeight(this)
  }

  render(width: number): string[] {
    const { lines, bodyWidth, raw, inset } = wrapMessage(this.text, width, this.ansi)
    // Raw view: the words alone, with no bar and no padding to come along in a copy.
    if (raw) return lines
    const prefix = `${this.ansi.bold(this.ansi.fg(this.accent, '▍'))} `
    return lines.map((line) => {
      const body = padLine(line, bodyWidth)
      return `${' '.repeat(inset)}${this.theme.surface(this.ansi, prefix)}${this.theme.surface(
        this.ansi,
        body,
      )}${this.theme.surface(this.ansi, ' '.repeat(inset))}`
    })
  }

  /** Shell history stays compact and free of fullscreen surface padding. */
  transcript(width: number): string[] {
    return wrapText(`you: ${this.text}`, Math.max(1, width))
  }
}

const renderMessage = UserMessage.prototype.render
