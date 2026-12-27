import type { Json } from './index.js'

export const MAX_FRAME = 256 * 1024

export function requireWire(condition: unknown): asserts condition {
  if (!condition) throw new Error('INVALID_REQUEST')
}

// JSON.parse checks grammar but loses duplicate members. Inspect the original tokens,
// including escaped member names, before making the parsed object available.
export function parseJson(bytes: Uint8Array): Json {
  try {
    requireWire(bytes.length > 0 && bytes.length <= MAX_FRAME)
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    const value = JSON.parse(text)
    const stack: Set<string>[] = []
    for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
      const token = match[0]
      if (token === '{' || token === '[') {
        requireWire(stack.length < 40)
        stack.push(new Set())
      } else if (token === '}' || token === ']') stack.pop()
      else if (token.startsWith('"')) {
        const s: string = JSON.parse(token)
        requireWire(!/[\uD800-\uDFFF]/u.test(s))
        let i = match.index + token.length
        while (/\s/.test(text.charAt(i))) i++
        if (text[i] === ':') {
          const keys = stack.at(-1)
          requireWire(keys && !keys.has(s) && !['__proto__', 'prototype', 'constructor'].includes(s))
          keys.add(s)
        }
      } else {
        const n = Number(token)
        requireWire(Math.abs(n) <= Number.MAX_SAFE_INTEGER && (!Number.isInteger(n) || String(n) === token))
      }
    }
    return value
  } catch {
    throw new Error('INVALID_REQUEST')
  }
}

export function packet(bytes: Uint8Array): Buffer {
  requireWire(bytes.length > 0 && bytes.length <= MAX_FRAME)
  const header = Buffer.alloc(4)
  header.writeUInt32BE(bytes.length)
  return Buffer.concat([header, bytes])
}

// Bounded even for one-byte reads. EOF mid-record is a protocol failure.
export async function* records(source: AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
  const header = Buffer.alloc(4)
  let part = header
  let used = 0
  for await (const chunk of source) {
    for (let offset = 0; offset < chunk.length; ) {
      const size = Math.min(chunk.length - offset, part.length - used)
      part.set(chunk.subarray(offset, offset + size), used)
      used += size
      offset += size
      if (used !== part.length) continue
      used = 0
      if (part === header) {
        const length = header.readUInt32BE()
        requireWire(length > 0 && length <= MAX_FRAME)
        part = Buffer.alloc(length)
      } else {
        yield part
        part = header
      }
    }
  }
  requireWire(part === header && used === 0)
}
