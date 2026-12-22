const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
export const decodeArtifact = (bytes: Uint8Array) => decoder.decode(bytes)

// Count the prefix consumed for one scalar, including the maximal subpart the UTF-8
// decoder consumes for one replacement character in malformed input.
function scalarWidth(bytes: Uint8Array, start: number) {
  const lead = bytes[start]!
  if (lead < 0xc2 || lead > 0xf4) return 1
  const second = bytes[start + 1] ?? 0
  const min = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80
  const max = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf
  if (second < min || second > max) return 1
  const width = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
  let used = 2
  while (used < width && ((bytes[start + used] ?? 0) & 0xc0) === 0x80) used++
  return used
}

export function utf8Boundary(bytes: Uint8Array, end: number) {
  if (((bytes[end] ?? 0) & 0xc0) !== 0x80) return end
  let start = end
  while (start > 0 && end - start < 3 && (bytes[start]! & 0xc0) === 0x80) start--
  return start + scalarWidth(bytes, start) > end ? start : end
}

export function sourceLength(bytes: Uint8Array, start: number, text: string) {
  let from = 0
  let at = start
  for (let i = text.indexOf('\uFFFD'); i >= 0; i = text.indexOf('\uFFFD', from)) {
    at += Buffer.byteLength(text.slice(from, i))
    at += scalarWidth(bytes, at)
    from = i + 1
  }
  return at - start + Buffer.byteLength(text.slice(from))
}

export function plainPage(bytes: Uint8Array, start: number, limit: number, budget: number) {
  const end = utf8Boundary(bytes, Math.min(limit, start + budget))
  const text = decodeArtifact(bytes.subarray(start, end))
  const cost = Buffer.byteLength(text)
  if (cost <= budget) return { text, end, cost }
  // Replacement characters can expand the rendered page. Map only the fitting prefix back.
  const rendered = Buffer.from(text)
  const kept = utf8Boundary(rendered, budget)
  const prefix = decodeArtifact(rendered.subarray(0, kept))
  return { text: prefix, end: start + sourceLength(bytes, start, prefix), cost: kept }
}
