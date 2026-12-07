// Pure-TypeScript ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level M, Versions 1..40).

const MAX_QR_BYTES = 2048
const CONTROL_CHARS = /\p{Cc}/u

// ECC Level M [ecCodewordsPerBlock, numBlocks] for versions 1..40 (ISO/IEC 18004 Table 9).
const LEVEL_M_SPEC: readonly (readonly [number, number])[] = [
  [10, 1],
  [16, 1],
  [26, 1],
  [18, 2],
  [24, 2],
  [16, 4],
  [18, 4],
  [22, 4],
  [22, 5],
  [26, 5],
  [30, 5],
  [22, 8],
  [22, 9],
  [24, 9],
  [24, 10],
  [28, 10],
  [28, 11],
  [26, 13],
  [26, 14],
  [26, 16],
  [26, 17],
  [28, 17],
  [28, 18],
  [28, 20],
  [28, 21],
  [28, 23],
  [28, 25],
  [28, 26],
  [28, 28],
  [28, 29],
  [28, 31],
  [28, 33],
  [28, 35],
  [28, 37],
  [28, 38],
  [28, 40],
  [28, 43],
  [28, 45],
  [28, 47],
  [28, 49],
]

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]!
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, root)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount)
  const rem = new Uint8Array(ecCount)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!
    rem.copyWithin(0, 1)
    rem[ecCount - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor)
    }
  }
  return rem
}

function rawDataModules(version: number): number {
  const size = 17 + 4 * version
  let count = size * size - 192 - 2 * (size - 16) - 31
  if (version >= 2) {
    const n = Math.floor(version / 7) + 2
    count -= (n * n - 3) * 25 - 2 * (n - 2) * 5
  }
  if (version >= 7) count -= 36
  return count
}

function dataCodewordCapacity(version: number): number {
  const [ecPerBlock, numBlocks] = LEVEL_M_SPEC[version - 1]!
  return Math.floor(rawDataModules(version) / 8) - ecPerBlock * numBlocks
}

function selectVersion(byteLength: number): number {
  for (let v = 1; v <= 40; v++) {
    const headerBits = 4 + (v <= 9 ? 8 : 16)
    const totalBits = headerBits + byteLength * 8
    if (totalBits <= dataCodewordCapacity(v) * 8) return v
  }
  throw new RangeError('QR payload exceeds version 40 capacity')
}

function encodeDataCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const cap = dataCodewordCapacity(version)
  const bits: number[] = []
  const push = (value: number, width: number) => {
    for (let i = width - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  push(0b0100, 4) // Byte mode
  push(bytes.length, version <= 9 ? 8 : 16)
  for (const byte of bytes) push(byte, 8)
  const terminator = Math.min(4, cap * 8 - bits.length)
  for (let i = 0; i < terminator; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)
  const out = new Uint8Array(cap)
  const dataBytes = bits.length / 8
  for (let i = 0; i < dataBytes; i++) {
    let b = 0
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j]!
    out[i] = b
  }
  for (let i = dataBytes; i < cap; i++) out[i] = (i - dataBytes) % 2 === 0 ? 0xec : 0x11
  return out
}

function interleaveBlocks(data: Uint8Array, version: number): Uint8Array {
  const [ecPerBlock, numBlocks] = LEVEL_M_SPEC[version - 1]!
  const totalCodewords = Math.floor(rawDataModules(version) / 8)
  const shortLen = Math.floor(data.length / numBlocks)
  const numLong = data.length % numBlocks
  const numShort = numBlocks - numLong
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (let i = 0; i < numBlocks; i++) {
    const len = shortLen + (i >= numShort ? 1 : 0)
    const block = data.subarray(offset, offset + len)
    offset += len
    dataBlocks.push(block)
    ecBlocks.push(rsRemainder(block, ecPerBlock))
  }
  const result = new Uint8Array(totalCodewords)
  let pos = 0
  const maxDataLen = shortLen + (numLong > 0 ? 1 : 0)
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) result[pos++] = block[i]!
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of ecBlocks) result[pos++] = ec[i]!
  }
  return result
}

function alignmentCenters(version: number): number[] {
  if (version === 1) return []
  const n = Math.floor(version / 7) + 2
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (n * 2 - 2)) * 2
  const coords = [6]
  for (let pos = version * 4 + 10; coords.length < n; pos -= step) coords.splice(1, 0, pos)
  return coords
}

function buildFunctionGrid(version: number): {
  size: number
  modules: Uint8Array
  isFunction: Uint8Array
} {
  const size = 17 + 4 * version
  const modules = new Uint8Array(size * size)
  const isFunction = new Uint8Array(size * size)
  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    const idx = r * size + c
    modules[idx] = dark ? 1 : 0
    isFunction[idx] = 1
  }
  for (let i = 0; i < size; i++) {
    setFn(6, i, i % 2 === 0)
    setFn(i, 6, i % 2 === 0)
  }
  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3))
        setFn(r0 + dr, c0 + dc, dist !== 2 && dist !== 4)
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  const centers = alignmentCenters(version)
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const isCorner =
        (i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)
      if (isCorner) continue
      const cr = centers[i]!
      const cc = centers[j]!
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFn(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
        }
      }
    }
  }
  // Reserve format info strips + fixed dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false)
      setFn(i, 8, false)
    }
  }
  for (let i = 0; i < 8; i++) setFn(8, size - 1 - i, false)
  for (let i = 0; i < 7; i++) setFn(size - 1 - i, 8, false)
  setFn(4 * version + 9, 8, true)

  if (version >= 7) {
    let rem = version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    const bits = (version << 12) | rem
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFn(a, b, dark)
      setFn(b, a, dark)
    }
  }
  return { size, modules, isFunction }
}

function drawFormatBits(modules: Uint8Array, size: number, mask: number): void {
  // ECC Level M format indicator is 0b00
  const data = mask & 0b111
  let rem = data
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  const bits = ((data << 10) | rem) ^ 0x5412
  const set = (r: number, c: number, dark: boolean) => {
    modules[r * size + c] = dark ? 1 : 0
  }
  for (let i = 0; i <= 5; i++) set(8, i, ((bits >>> (14 - i)) & 1) !== 0)
  set(8, 7, ((bits >>> 8) & 1) !== 0)
  set(8, 8, ((bits >>> 7) & 1) !== 0)
  set(7, 8, ((bits >>> 6) & 1) !== 0)
  for (let i = 9; i < 15; i++) set(14 - i, 8, ((bits >>> (14 - i)) & 1) !== 0)
  for (let i = 0; i < 8; i++) set(8, size - 1 - i, ((bits >>> i) & 1) !== 0)
  for (let i = 0; i < 7; i++) set(size - 1 - i, 8, ((bits >>> (14 - i)) & 1) !== 0)
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0
    case 1:
      return r % 2 === 0
    case 2:
      return c % 3 === 0
    case 3:
      return (r + c) % 3 === 0
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

function finderRunPenalty(history: readonly number[]): number {
  const n = history[1]!
  const core = n > 0 && history[2] === n && history[3] === 3 * n && history[4] === n && history[5] === n
  if (!core) return 0
  let count = 0
  if (history[0]! >= 4 * n && history[6]! >= n) count++
  if (history[6]! >= 4 * n && history[0]! >= n) count++
  return count * 40
}

function scorePenalty(modules: Uint8Array, size: number): number {
  let penalty = 0
  let darkCount = 0
  for (let r = 0; r < size; r++) {
    let runColor = -1
    let runLen = 0
    const hist = [0, 0, 0, 0, 0, 0, 0]
    for (let c = 0; c < size; c++) {
      const m = modules[r * size + c]!
      darkCount += m
      if (m === runColor) {
        runLen++
        if (runLen === 5) penalty += 3
        else if (runLen > 5) penalty += 1
      } else {
        if (runColor === 0) penalty += finderRunPenalty(hist)
        hist.pop()
        hist.unshift(runLen)
        runColor = m
        runLen = 1
      }
      if (r + 1 < size && c + 1 < size) {
        if (
          m === modules[r * size + c + 1] &&
          m === modules[(r + 1) * size + c] &&
          m === modules[(r + 1) * size + c + 1]
        )
          penalty += 3
      }
    }
    if (runColor === 0) {
      hist.pop()
      hist.unshift(runLen)
      penalty += finderRunPenalty(hist)
    }
  }
  for (let c = 0; c < size; c++) {
    let runColor = -1
    let runLen = 0
    for (let r = 0; r < size; r++) {
      const m = modules[r * size + c]!
      if (m === runColor) {
        runLen++
        if (runLen === 5) penalty += 3
        else if (runLen > 5) penalty += 1
      } else {
        runColor = m
        runLen = 1
      }
    }
  }
  const total = size * size
  const deviation = Math.abs(darkCount * 20 - total * 10)
  penalty += Math.floor(deviation / total) * 10
  return penalty
}

function placeCodewords(
  modules: Uint8Array,
  isFunction: Uint8Array,
  size: number,
  codewords: Uint8Array,
): void {
  let bitIdx = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert
      for (let j = 0; j < 2; j++) {
        const c = right - j
        const idx = r * size + c
        if (isFunction[idx]) continue
        let dark = 0
        if (bitIdx < totalBits) {
          dark = (codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1
          bitIdx++
        }
        modules[idx] = dark
      }
    }
  }
}

export type QrMatrix = Readonly<{
  version: number
  size: number
  modules: Uint8Array
}>

/** Encodes a bounded UTF-8 string (1..2048 bytes, no control chars) into an ISO/IEC 18004 QR matrix. */
export function encodeQrMatrix(payload: string): QrMatrix {
  if (typeof payload !== 'string' || payload.length === 0 || CONTROL_CHARS.test(payload)) {
    throw new RangeError('Invalid QR payload')
  }
  const bytes = new TextEncoder().encode(payload)
  if (bytes.length === 0 || bytes.length > MAX_QR_BYTES) {
    throw new RangeError('QR payload exceeds 2048 bytes')
  }
  const version = selectVersion(bytes.length)
  const dataCodewords = encodeDataCodewords(bytes, version)
  const interleaved = interleaveBlocks(dataCodewords, version)
  const { size, modules: baseModules, isFunction } = buildFunctionGrid(version)
  placeCodewords(baseModules, isFunction, size, interleaved)

  let bestMask = 0
  let bestPenalty = Number.POSITIVE_INFINITY
  let bestModules = baseModules
  for (let mask = 0; mask < 8; mask++) {
    const candidate = new Uint8Array(baseModules)
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const idx = r * size + c
        if (!isFunction[idx] && maskBit(mask, r, c)) candidate[idx] = candidate[idx]! ^ 1
      }
    }
    drawFormatBits(candidate, size, mask)
    const penalty = scorePenalty(candidate, size)
    if (penalty < bestPenalty) {
      bestPenalty = penalty
      bestMask = mask
      bestModules = candidate
    }
  }
  void bestMask
  return { version, size, modules: bestModules }
}

/** Converts a QR matrix into a compact single-path SVG `d` attribute with horizontal run merging. */
export function qrMatrixToSvgPath(matrix: QrMatrix, quietZone = 4): string {
  const { size, modules } = matrix
  const segments: string[] = []
  for (let r = 0; r < size; r++) {
    let c = 0
    while (c < size) {
      if (modules[r * size + c] !== 1) {
        c++
        continue
      }
      const start = c
      while (c < size && modules[r * size + c] === 1) c++
      const run = c - start
      segments.push(`M${start + quietZone},${r + quietZone}h${run}v1h-${run}z`)
    }
  }
  return segments.join('')
}
