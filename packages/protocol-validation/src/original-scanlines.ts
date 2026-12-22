export type ScanlinePass = Readonly<{ length: number; count: number }>

export async function inflateOriginalScanlines(
  compressed: Uint8Array,
  expected: number,
  passes: readonly ScanlinePass[],
  signal: AbortSignal,
) {
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(new Uint8Array(compressed))
      controller.close()
    },
  })
  const reader = source.pipeThrough(new DecompressionStream('deflate'), { signal }).getReader()
  let produced = 0,
    nextRow = 0,
    pass = 0,
    row = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      const end = produced + value.length
      if (end > expected) throw new Error('PNG exceeds its scanlines')
      while (nextRow < end) {
        const current = passes[pass]
        if (!current || value[nextRow - produced]! > 4) throw new Error('Invalid PNG scanline')
        nextRow += current.length
        if (++row === current.count) {
          pass++
          row = 0
        }
      }
      produced = end
    }
    if (produced !== expected || pass !== passes.length) throw new Error('Incomplete PNG scanlines')
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
