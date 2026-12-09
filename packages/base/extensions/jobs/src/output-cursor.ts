import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

export type OutputPosition = {
  generation: string
  stdoutStart: number
  stderrStart: number
  lost: number
}
export const outputPosition = (): OutputPosition => ({
  generation: randomUUID(),
  stdoutStart: 0,
  stderrStart: 0,
  lost: 0,
})

const nonnegative = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const uuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v)
const invalid = () =>
  new Error('JOB_CURSOR_INVALID: invalid or foreign job cursor; read the owned job without a cursor')

/** Decode only canonical, bounded tokens. Node's base64 decoder also accepts ignored suffix bytes. */
function decode(part: string) {
  const bytes = Buffer.from(part, 'base64url')
  if (!part || bytes.toString('base64url') !== part) throw invalid()
  return bytes
}

/** Stateless authenticated cursors cannot be transplanted to another owner, job or registry. */
export class OutputCursors {
  private readonly epoch = randomUUID()
  private readonly key = randomBytes(32)

  read(owner: string, id: string, position: OutputPosition, stdout: string, stderr: string, cursor?: string) {
    const scope = [owner, id, position.generation]
    const ends = [
      position.stdoutStart + Buffer.byteLength(stdout),
      position.stderrStart + Buffer.byteLength(stderr),
    ]
    let offsets = [position.stdoutStart, position.stderrStart]
    let gap = false
    if (cursor !== undefined) {
      if (cursor.length > 4096) throw invalid()
      const parts = cursor.trim().split('.')
      try {
        const payload = parts[0]!
        const data = JSON.parse(decode(payload).toString('utf8'))
        if (parts.length === 1) {
          // Old clients supplied unsigned {v,s,c} positions. Never use their offsets.
          if (
            !data ||
            data.v !== 1 ||
            !nonnegative(data.s) ||
            !nonnegative(data.c) ||
            Object.keys(data).length !== 3
          )
            throw invalid()
          gap = true
        } else {
          if (
            parts.length !== 2 ||
            !Array.isArray(data) ||
            (data.length !== 6 && data.length !== 7) ||
            data[0] !== owner ||
            data[1] !== id ||
            !uuid(data[2]) ||
            !data.slice(3, 6).every(nonnegative) ||
            (data.length === 7 && !uuid(data[6]))
          )
            throw invalid()
          const signature = decode(parts[1]!)
          if (signature.length !== 32) throw invalid()
          const stale = data[2] !== position.generation
          // After restart the old signer is gone. An obsolete token can only request a new read
          // of the independently authorized current job. It never selects a job or an offset.
          if (!stale || data[6] === this.epoch) {
            const mac = createHmac('sha256', this.key).update(payload).digest()
            if (!timingSafeEqual(mac, signature)) throw invalid()
          }
          if (stale || data[3] > ends[0]! || data[4] > ends[1]! || data[5] > position.lost) gap = true
          else {
            offsets = [data[3], data[4]]
            gap = offsets[0]! < position.stdoutStart || offsets[1]! < position.stderrStart
          }
        }
      } catch {
        throw invalid()
      }
    }
    const slice = (text: string, offset: number, start: number) => {
      const bytes = Buffer.from(text)
      let at = Math.max(0, offset - start)
      while (at < bytes.length && (bytes[at]! & 0xc0) === 0x80) at++
      return bytes.subarray(at).toString('utf8')
    }
    const payload = Buffer.from(JSON.stringify([...scope, ...ends, position.lost, this.epoch])).toString(
      'base64url',
    )
    const next = `${payload}.${createHmac('sha256', this.key).update(payload).digest('base64url')}`
    return {
      stdout: slice(stdout, offsets[0]!, position.stdoutStart),
      stderr: slice(stderr, offsets[1]!, position.stderrStart),
      cursor: next,
      nextCursor: next,
      cursorReset: gap,
      gap,
    }
  }
}
