import { createHash } from 'node:crypto'

const root = 'https://raw.githubusercontent.com/AgnesAI-Labs/agh-plugin-market/main/docs/gallery/'
const limit = 512 * 1024

/** No caller-supplied origin, redirects, cookies or arbitrary filenames. */
export async function marketImage(path: string, fetcher = fetch): Promise<Buffer | undefined> {
  const digest = /^\/market-gallery\/([0-9a-f]{64})\.webp$/.exec(path)?.[1]
  if (!digest) return
  const response = await fetcher(`${root}${digest}.webp`, {
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    return
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > limit) {
      await reader.cancel()
      return
    }
    chunks.push(value)
  }
  const bytes = Buffer.concat(chunks)
  if (
    bytes.toString('latin1', 0, 4) !== 'RIFF' ||
    bytes.toString('latin1', 8, 12) !== 'WEBP' ||
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    createHash('sha256').update(bytes).digest('hex') !== digest
  )
    return
  return bytes
}
