/** Portable SHA-256 for UTF-8 protocol identities; no host APIs or I/O.
 * FIPS 180-4 compression. Derived from Agnes' separately version-locked decoder implementation.
 * Unpaired UTF-16 surrogates encode as U+FFFD, matching UTF-8 TextEncoder/Node behavior.
 */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
])

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n))

/** Encode Unicode scalar values without requiring a global TextEncoder. */
function utf8(text: string): number[] {
  const out: number[] = []
  for (const ch of text) {
    const point = ch.codePointAt(0) as number
    const c = point >= 0xd800 && point <= 0xdfff ? 0xfffd : point
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
  }
  return out
}

/** Incremental byte SHA-256. One unfinished 64-byte block is retained.
 * Aligned spans are compressed in place, so a large update does not copy each block first.
 * Empty updates, arbitrary splits and a second finalization keep the previous contract.
 */
export class IncrementalSha256 {
  private h = new Int32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ])
  private w = new Uint32Array(64)
  private block = new Uint8Array(64)
  private used = 0
  private length = 0
  private finished = false

  update(bytes: Uint8Array): this {
    if (this.finished) throw new Error('SHA-256 is already finalized.')
    this.length += bytes.length
    let at = 0
    if (this.used) {
      const count = Math.min(64 - this.used, bytes.length)
      this.block.set(bytes.subarray(0, count), this.used)
      this.used += count
      at = count
      if (this.used === 64) {
        this.compress(this.block, 0, 64)
        this.used = 0
      }
    }
    // Modulo stays exact for every Uint8Array length. A signed `x & ~63` truncates past 2 GiB.
    const span = bytes.length - at
    const blocks = span - (span % 64)
    if (blocks) at = this.compress(bytes, at, blocks)
    if (at < bytes.length) {
      this.block.set(bytes.subarray(at), 0)
      this.used = bytes.length - at
    }
    return this
  }

  digest(): string {
    if (this.finished) throw new Error('SHA-256 is already finalized.')
    const bitLen = this.length * 8
    const tail = new Uint8Array(this.used < 56 ? 64 : 128)
    tail.set(this.block.subarray(0, this.used))
    tail[this.used] = 0x80
    const view = new DataView(tail.buffer)
    view.setUint32(tail.length - 8, Math.floor(bitLen / 0x100000000))
    view.setUint32(tail.length - 4, bitLen >>> 0)
    this.update(tail.subarray(this.used))
    this.finished = true
    let hex = ''
    for (let i = 0; i < 8; i++) hex += ((this.h[i] as number) >>> 0).toString(16).padStart(8, '0')
    return hex
  }

  private compress(buf: Uint8Array, offset: number, len: number): number {
    const w = this.w
    const h = this.h
    let o = offset
    while (len >= 64) {
      for (let i = 0; i < 16; i++) {
        const p = o + (i << 2)
        w[i] =
          (((buf[p] as number) & 255) << 24) |
          (((buf[p + 1] as number) & 255) << 16) |
          (((buf[p + 2] as number) & 255) << 8) |
          ((buf[p + 3] as number) & 255)
      }
      for (let i = 16; i < 64; i++) {
        const w15 = w[i - 15] as number
        const w2 = w[i - 2] as number
        const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)
        const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10)
        w[i] = ((((w[i - 16] as number) + s0) | 0) + (((w[i - 7] as number) + s1) | 0)) | 0
      }
      let a = h[0] as number
      let b = h[1] as number
      let c = h[2] as number
      let d = h[3] as number
      let e = h[4] as number
      let f = h[5] as number
      let g = h[6] as number
      let hh = h[7] as number
      for (let i = 0; i < 64; i++) {
        const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
        const ch = (e & f) ^ (~e & g)
        const t1 = (hh + s1 + ch + (K[i] as number) + (w[i] as number)) | 0
        const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
        const maj = (a & b) ^ (a & c) ^ (b & c)
        hh = g
        g = f
        f = e
        e = (d + t1) | 0
        d = c
        c = b
        b = a
        a = (t1 + ((s0 + maj) | 0)) | 0
      }
      h[0] = ((h[0] as number) + a) | 0
      h[1] = ((h[1] as number) + b) | 0
      h[2] = ((h[2] as number) + c) | 0
      h[3] = ((h[3] as number) + d) | 0
      h[4] = ((h[4] as number) + e) | 0
      h[5] = ((h[5] as number) + f) | 0
      h[6] = ((h[6] as number) + g) | 0
      h[7] = ((h[7] as number) + hh) | 0
      o += 64
      len -= 64
    }
    return o
  }
}

export function sha256Hex(text: string): string {
  return new IncrementalSha256().update(Uint8Array.from(utf8(text))).digest()
}
