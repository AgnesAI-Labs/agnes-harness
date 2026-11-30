import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MediaHistoryItem, MediaHistoryReadResult, MediaKind } from '@agnes/protocol'

const MAX_HISTORY_ITEMS = 500
const DEFAULT_READ_LENGTH = 512 * 1024
const MAX_READ_LENGTH = 1024 * 1024

function extForMime(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case 'image/jpeg':
      return 'jpg'
    case 'image/webp':
      return 'webp'
    case 'video/mp4':
      return 'mp4'
    case 'video/webm':
      return 'webm'
    default:
      return 'png'
  }
}

type StoredEntry = MediaHistoryItem & { fileName: string }

/**
 * Persistent global media gallery under `<dataDir>/media/` for standalone Studio creations.
 * Stores metadata in `index.json` and raw immutable files under `files/`.
 */
export class MediaLibraryStore {
  private readonly rootDir: string
  private readonly filesDir: string
  private readonly indexPath: string
  private queue: Promise<unknown> = Promise.resolve()

  constructor(dataDir: string) {
    this.rootDir = join(dataDir, 'media')
    this.filesDir = join(this.rootDir, 'files')
    this.indexPath = join(this.rootDir, 'index.json')
  }

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn)
    this.queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async ensureDirs(): Promise<void> {
    await mkdir(this.filesDir, { recursive: true, mode: 0o700 })
  }

  private async loadIndex(): Promise<StoredEntry[]> {
    try {
      const text = await readFile(this.indexPath, 'utf8')
      const parsed = JSON.parse(text)
      return Array.isArray(parsed) ? (parsed as StoredEntry[]) : []
    } catch {
      return []
    }
  }

  private async saveIndex(entries: readonly StoredEntry[]): Promise<void> {
    await this.ensureDirs()
    await writeFile(this.indexPath, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 })
  }

  private publicItem(entry: StoredEntry): MediaHistoryItem {
    const { fileName: _drop, ...item } = entry
    return item
  }

  async put(input: {
    kind: MediaKind
    prompt: string
    revisedPrompt?: string
    route: string
    model: string
    modelLabel?: string
    aspectRatio?: string
    durationSec?: number
    mimeType: string
    bytes: Uint8Array
  }): Promise<MediaHistoryItem> {
    return this.serialized(async () => {
      await this.ensureDirs()
      const id = randomUUID()
      const sha256 = createHash('sha256').update(input.bytes).digest('hex')
      const fileName = `${id}.${extForMime(input.mimeType)}`
      await writeFile(join(this.filesDir, fileName), input.bytes, { mode: 0o600 })
      const entry: StoredEntry = {
        id,
        kind: input.kind,
        prompt: input.prompt,
        ...(input.revisedPrompt ? { revisedPrompt: input.revisedPrompt } : {}),
        route: input.route,
        model: input.model,
        ...(input.modelLabel ? { modelLabel: input.modelLabel } : {}),
        ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
        ...(input.durationSec === undefined ? {} : { durationSec: input.durationSec }),
        mimeType: input.mimeType,
        size: input.bytes.byteLength,
        sha256,
        createdAt: new Date().toISOString(),
        fileName,
      }
      const entries = await this.loadIndex()
      entries.unshift(entry)
      while (entries.length > MAX_HISTORY_ITEMS) {
        const evicted = entries.pop()
        if (evicted) await rm(join(this.filesDir, evicted.fileName), { force: true }).catch(() => undefined)
      }
      await this.saveIndex(entries)
      return this.publicItem(entry)
    })
  }

  async list(filter?: { kind?: MediaKind; limit?: number }): Promise<MediaHistoryItem[]> {
    const entries = await this.loadIndex()
    const filtered = filter?.kind ? entries.filter((e) => e.kind === filter.kind) : entries
    const limit = Math.min(Math.max(filter?.limit ?? 50, 1), 100)
    return filtered.slice(0, limit).map((e) => this.publicItem(e))
  }

  async readChunk(
    id: string,
    offset = 0,
    length = DEFAULT_READ_LENGTH,
  ): Promise<MediaHistoryReadResult | undefined> {
    const entries = await this.loadIndex()
    const entry = entries.find((e) => e.id === id)
    if (!entry) return undefined
    const boundedLength = Math.min(Math.max(1, length), MAX_READ_LENGTH)
    const boundedOffset = Math.max(0, Math.min(offset, entry.size))
    const toRead = Math.min(boundedLength, Math.max(0, entry.size - boundedOffset))
    const buffer = Buffer.alloc(toRead)
    if (toRead > 0) {
      const handle = await open(join(this.filesDir, entry.fileName), 'r')
      try {
        await handle.read(buffer, 0, toRead, boundedOffset)
      } finally {
        await handle.close()
      }
    }
    return {
      id: entry.id,
      mimeType: entry.mimeType,
      size: entry.size,
      sha256: entry.sha256,
      offset: boundedOffset,
      eof: boundedOffset + toRead >= entry.size,
      data: buffer.toString('base64'),
    }
  }

  async delete(id: string): Promise<boolean> {
    return this.serialized(async () => {
      const entries = await this.loadIndex()
      const idx = entries.findIndex((e) => e.id === id)
      if (idx === -1) return false
      const [removed] = entries.splice(idx, 1)
      await this.saveIndex(entries)
      if (removed) await rm(join(this.filesDir, removed.fileName), { force: true }).catch(() => undefined)
      return true
    })
  }
}
