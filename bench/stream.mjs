import { createReadStream } from 'node:fs'
import { createGunzip } from 'node:zlib'

// Avoid surfacing private message fragments in JSON parser errors.
function parse(line, number, partial = false) {
  let entry
  try {
    entry = JSON.parse(line)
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
