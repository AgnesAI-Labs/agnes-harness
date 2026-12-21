import type { AdapterStreamOptions } from '../../adapter.js'

type Count = NonNullable<AdapterStreamOptions['checkPrivateDelta']>
type Kind = Parameters<Count>[0]
type Raw = Record<string, unknown>
const record = (v: unknown): Raw => (v && typeof v === 'object' ? (v as Raw) : {})
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** Pi awaits this hook before mutating its partial message or queuing the translated delta.
 * Final item snapshots repeat the deltas. Check their size against the same block's admission
 * before the SDK joins or replaces it, without retaining either copy of the text. */
function privateOutputObserver(api: string, count: Count) {
  const sizes = new Map<string, number>()
  const append = (kind: Kind, value: unknown, index: unknown = 0) => {
    if (typeof value !== 'string' || !value) return
    count(kind, value)
    const key = kind + '/' + index
    sizes.set(key, (sizes.get(key) ?? 0) + Buffer.byteLength(value))
  }
  const snapshot = (kind: Kind, index: unknown, parts: unknown[], separator = '') => {
    const key = kind + '/' + index
    const admitted = sizes.get(key) ?? 0
    let bytes = 0
    for (const [i, value] of parts.entries()) {
      const part = typeof value === 'string' ? value : (record(value).text ?? record(value).refusal)
      if (typeof part !== 'string') continue
      bytes += Buffer.byteLength(part) + (i ? separator.length : 0)
      if (!admitted) {
        if (i) append(kind, separator, index)
        append(kind, part, index)
      }
    }
    if (admitted && bytes > admitted) throw new Error('Unverified private output replacement')
  }
  return (value: unknown) => {
    const event = record(value)
    const delta = record(event.delta)
    if (api === 'anthropic-messages') {
      const block = event.type === 'content_block_start' ? record(event.content_block) : delta
      append('text_delta', block.text, event.index)
      append('thinking_delta', block.thinking, event.index)
    } else if (api === 'openai-completions' || api === 'mistral-conversations') {
      const item = record(record(list(event.choices)[0]).delta)
      append('thinking_delta', item.reasoning_content || item.reasoning || item.reasoning_text)
      append('text_delta', item.content)
      for (const part of list(item.content)) {
        append('text_delta', typeof part === 'string' ? part : record(part).text)
        for (const thought of list(record(part).thinking)) append('thinking_delta', record(thought).text)
      }
      for (const detail of list(item.reasoning_details)) {
        append('thinking_delta', record(detail).text ?? record(detail).summary ?? record(detail).data)
      }
    } else if (api.endsWith('responses')) {
      const index = event.output_index
      switch (event.type) {
        case 'response.output_text.delta':
        case 'response.refusal.delta':
          append('text_delta', event.delta, index)
          break
        case 'response.reasoning_summary_text.delta':
        case 'response.reasoning_text.delta':
          append('thinking_delta', event.delta, index)
          break
        case 'response.reasoning_summary_part.done':
          append('thinking_delta', '\n\n', index)
          break
        case 'response.output_item.done': {
          const item = record(event.item)
          const reasoning = item.type === 'reasoning'
          if (reasoning) snapshot('thinking_delta', index, list(item.summary), '\n\n')
          if (reasoning || item.type === 'message')
            snapshot(
              reasoning ? 'thinking_delta' : 'text_delta',
              index,
              list(item.content),
              reasoning ? '\n\n' : '',
            )
          break
        }
      }
    } else if (api === 'pi-messages') {
      if (event.type === 'text_delta' || event.type === 'thinking_delta')
        append(event.type, event.delta, event.contentIndex)
      if (event.type === 'text_end' || event.type === 'thinking_end')
        snapshot(event.type === 'text_end' ? 'text_delta' : 'thinking_delta', event.contentIndex, [
          event.content,
        ])
    } else if (api === 'bedrock-converse-stream') {
      const part = record(record(event.contentBlockDelta).delta)
      append('text_delta', part.text)
      append('thinking_delta', record(part.reasoningContent).text)
    } else if (api === 'google-generative-ai' || api === 'google-vertex') {
      for (const part of list(record(record(list(event.candidates)[0]).content).parts)) {
        append(record(part).thought ? 'thinking_delta' : 'text_delta', record(part).text)
      }
    } else throw new Error('Private output accounting unavailable')
  }
}

export const privateOutputError = {
  type: 'error',
  code: 'CONTRACT_MISMATCH',
  reason: 'error',
  retryable: false,
  message: 'Private output limit exceeded.',
} as const

export function producerEvents(
  api: string,
  options: AdapterStreamOptions,
  inner: AbortController,
  observe?: (event: unknown) => void,
) {
  const check = options.checkPrivateDelta && privateOutputObserver(api, options.checkPrivateDelta)
  let overflow = false
  const onProviderStreamEvent = (event: unknown) => {
    try {
      check?.(event)
    } catch {
      overflow = true
      inner.abort()
      throw new Error(privateOutputError.message)
    }
    observe?.(event)
  }
  return { options: check || observe ? { onProviderStreamEvent } : {}, exceeded: () => overflow }
}
