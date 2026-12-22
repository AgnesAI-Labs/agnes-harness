import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'
import { initializeHome } from '@agnes/host'
import { decodeSafeImageBytes, USER_MESSAGE_IMAGE_LIMITS } from '@agnes/protocol'
import { createClient, JsonRpcError, memoryJournal } from '@agnes/sdk'
import { expect, it, onTestFinished } from 'vitest'
import { startLoopProvider } from './fixtures/loop-provider.js'
import { bounded, spawnDaemon, stopDaemon, writeProfile } from './fixtures/managed-probe.js'
import { SOURCE_WORKER_STARTUP_MS } from './source-transpile-cache.js'

const entry = fileURLToPath(new URL('./fixtures/source-loop-daemon.ts', import.meta.url))
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><title>SVG_PRIVATE_CONTENT</title></svg>')
// Solid 16x16 RGB PNG.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAGElEQVR4nGMI7RAkCTGMaugYDaXQ4Zo0AMxk7gHVL4fcAAAAAElFTkSuQmCC',
  'base64',
)

// Uncompressed black RGB scanlines exceed both the legacy 4 MiB read limit and the 1456² delivery limit.
function largePng() {
  function chunk(type: string, data: Buffer) {
    const bytes = Buffer.alloc(12 + data.length)
    bytes.writeUInt32BE(data.length, 0)
    bytes.write(type, 4, 'ascii')
    data.copy(bytes, 8)
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
    return bytes
  }
  const edge = 1536
  const header = Buffer.alloc(13)
  header.writeUInt32BE(edge, 0)
  header.writeUInt32BE(edge, 4)
  header[8] = 8
  header[9] = 2
  const rows = Buffer.alloc(edge * (1 + 3 * edge))
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 0 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

type Message = {
  role: string
  content?: string | Array<{ type: string; image_url?: { url: string } }>
}

async function withDaemon<T>(
  home: string,
  cwd: string,
  run: (sdk: ReturnType<typeof createClient>) => Promise<T>,
) {
  const daemon = spawnDaemon(entry, [home, cwd], home)
  try {
    await bounded(daemon.ready, 'source daemon boot')
    const { socketPath } = JSON.parse(readFileSync(join(home, 'daemon', 'owner.json'), 'utf8')) as {
      socketPath: string
    }
    onTestFinished(() => rmSync(dirname(socketPath), { recursive: true, force: true }))
    const sdk = createClient({
      journal: memoryJournal(),
      auth: { kind: 'local' },
      transport: { kind: 'unix', path: socketPath },
      timeouts: { request: SOURCE_WORKER_STARTUP_MS },
    })
    try {
      await sdk.initialize()
      return await run(sdk)
    } catch (error) {
      // The SDK reports the failed image step under a generic INTERNAL_ERROR.
      if (error instanceof JsonRpcError && error.data.error)
        throw new Error(JSON.stringify(error.data.error), { cause: error })
      throw error
    } finally {
      await sdk.close()
    }
  } finally {
    await stopDaemon(daemon.child, daemon.exited)
  }
}

it.skipIf(process.platform === 'win32')(
  'keeps SVGs as references and delivers small and resized PNGs through follow-ups and a daemon restart',
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agnes-tool-images-')))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const home = join(root, 'home')
    const cwd = join(root, 'workspace')
    initializeHome(home, 'local-dev')
    mkdirSync(cwd)
    writeFileSync(join(cwd, 'drawing.svg'), svg)
    writeFileSync(join(cwd, 'sample.png'), png)
    const large = largePng()
    expect(large.length).toBeGreaterThan(4 * 1024 * 1024)
    writeFileSync(join(cwd, 'large.png'), large)
    const files = [{ path: 'drawing.svg' }, { path: 'sample.png' }, { path: 'large.png' }]
    const provider = await startLoopProvider({
      toolProbes: { PRESENT_IMAGES: { name: 'present', arguments: { files } } },
    })
    onTestFinished(() => provider.close())
    writeProfile(home, provider.baseUrl, { vision: true })

    const sessionId = await withDaemon(home, cwd, async (sdk) => {
      const session = await sdk.session.new({ cwd })
      expect((await bounded(session.prompt('PRESENT_IMAGES'), 'present')).reason).toBe('completed')
      expect((await bounded(session.prompt('What is the refund window?'), 'follow-up')).reason).toBe(
        'completed',
      )
      return session.id
    })
    // A resumed session must use the authorized copies, even if the workspace files are gone.
    for (const file of files) rmSync(join(cwd, file.path))
    await withDaemon(home, cwd, async (sdk) => {
      const resumed = await sdk.session.load(sessionId, { cwd })
      expect((await bounded(resumed.prompt('Repeat the answer.'), 'resumed follow-up')).reason).toBe(
        'completed',
      )
      for (const [mime, bytes] of [
        ['image/svg+xml', svg],
        ['image/png', png],
      ] as const) {
        const artifact = {
          sha256: createHash('sha256').update(bytes).digest('hex'),
          size: bytes.length,
          mime,
        }
        await expect(
          sdk.call('_agnes/v1/artifact.read', { sessionId, laneId: 'main', artifact }),
        ).resolves.toMatchObject({ ok: true, status: 200, artifact, base64: bytes.toString('base64') })
      }
    })

    // The endpoint also receives title requests. Only conversation requests carry the tool result.
    const originalBase64 = large.toString('base64')
    const requests = provider.requests
      .map((raw) => {
        expect(raw).not.toContain('SVG_PRIVATE_CONTENT')
        expect(raw).not.toContain(svg.toString('base64'))
        expect(raw.includes(originalBase64)).toBe(false)
        return JSON.parse(raw) as Message[]
      })
      .filter((messages) => messages.some((message) => message.role === 'tool'))
    expect(requests).toHaveLength(3)
    expect(JSON.stringify(requests[1])).toContain('What is the refund window?')
    expect(JSON.stringify(requests[2])).toContain('Repeat the answer.')
    const svgUri = `artifact://${createHash('sha256').update(svg).digest('hex')}`
    for (const messages of requests) {
      expect(messages.find((message) => message.role === 'tool')?.content).toContain(svgUri)
      const images = messages.flatMap(({ content }) =>
        Array.isArray(content) ? content.filter((part) => part.type === 'image_url') : [],
      )
      const prefix = 'data:image/png;base64,'
      const delivered = images.map((part) => {
        const url = part.image_url?.url ?? ''
        expect(url.startsWith(prefix)).toBe(true)
        const bytes = Buffer.from(url.slice(prefix.length), 'base64')
        expect(bytes.length).toBeLessThanOrEqual(4 * 1024 * 1024)
        const { width, height } = decodeSafeImageBytes(
          { bytes, mimeType: 'image/png' },
          USER_MESSAGE_IMAGE_LIMITS,
        )
        return { width, height, originalSmall: bytes.equals(png) }
      })
      expect(delivered).toEqual([
        { width: 16, height: 16, originalSmall: true },
        { width: 1456, height: 1456, originalSmall: false },
      ])
    }
  },
  2 * SOURCE_WORKER_STARTUP_MS + 60_000,
)
