import { createReadStream } from 'node:fs'
import { createGunzip } from 'node:zlib'

// Node 24 exposes the original numeric token to the reviver. Keep tokens that
// would change on a JSON round trip, including nanosecond timestamps.
export function parseEvidence(text) {
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value === 'number' && String(value) !== context.source) return JSON.rawJSON(context.source)
    return value
  })
}

// Avoid surfacing private message fragments in JSON parser errors.
function parse(line, number, partial = false) {
  let entry
  try {
    entry = parseEvidence(line)
  } catch {
    if (partial) return
    throw new Error(`Malformed log record on line ${number}`)
  }
  if (entry?.schema === 'agnes-cli-event/v1' && typeof entry.event?.type === 'string') return entry.event
  if (entry?.v !== 'agnes-cli-result/v1') throw new Error(`Unrecognized log record on line ${number}`)
}

export async function* events(path, allowTruncatedTail = false) {
  const file = createReadStream(path)
  const input = path.endsWith('.gz') ? file.compose(createGunzip()) : file
  let pending = ''
  let n = 0
  for await (const chunk of input.setEncoding('utf8')) {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop()
    for (const line of lines) {
      n++
      if (!line.trim()) continue
      const event = parse(line, n)
      if (event) yield event
    }
  }
  if (pending.trim()) {
    const event = parse(pending, n + 1, allowTruncatedTail)
    if (event) yield event
  }
}
