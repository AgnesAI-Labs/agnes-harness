import type { StoredEvent } from './types.js'

// Keep the physical body unchanged for the event version and authorized audit.
// Searchable assistant text and the model's event read share this allowlist.
function isAnswer(type: string) {
  return type === 'assistant/message' || type === 'assistant/output' || type === 'x/core/context-summary'
}

export function displayedData(type: string, data: unknown): unknown {
  if (!isAnswer(type)) return data
  const value = data as {
    content?: unknown
    text?: unknown
    type?: unknown
    summary?: { modelBlock?: { text?: unknown } }
  } | null
  if (type === 'x/core/context-summary') {
    const text = value?.summary === undefined ? value?.text : value.summary?.modelBlock?.text
    return typeof text === 'string' ? { text } : undefined
  }
  if (Array.isArray(value?.content)) {
    const content = value.content.flatMap((b) =>
      b?.type === 'text' && typeof b.text === 'string' ? [{ type: 'text', text: b.text }] : [],
    )
    return content.length ? { content } : undefined
  }
  return value?.content === undefined && value?.type === undefined && typeof value?.text === 'string'
    ? { text: value.text }
    : undefined
}

export function modelEventBody(event: StoredEvent): string {
  if (!isAnswer(event.type)) return event.body
  if (event.truncated) return '[Incomplete event. Indexed display text only.]\n' + event.text
  let data: unknown
  try {
    data = JSON.parse(event.body)
  } catch {
    return '[Unreadable event. Original not displayed.]'
  }
  const displayed = displayedData(event.type, data)
  return displayed === undefined
    ? '[No displayable message text.]'
    : '[Displayed text only.]\n' + JSON.stringify(displayed)
}
