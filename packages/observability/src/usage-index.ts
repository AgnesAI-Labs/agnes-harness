import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { createPrivateFileSync, renameWriteThrough, syncDirectory } from '@agnes/system-node'
import {
  isMissing,
  readUsageFile,
  readUsageLocation,
  removeUsageFile,
  removeUsageFiles,
  usageDigest,
  usageFailure,
  usageNames,
} from './usage-journal.js'

type Row = [key: string, value: unknown]
type Page = { version: 1; leaf: boolean; rows: Row[] }
type StoredPage = Page & { generation: string; id: number; digest: string }
type PageRef = { id: number; digest: string }
type Step = { page: PageRef; child: number }
type Cleanup = {
  ids: readonly number[]
  position: number
  temporary: boolean
  durable: boolean
  changed: boolean
  bytes: number | undefined
}
const maximum = 1024 * 1024
const owned = /^metadata-v1-(?:root|[0-9]{10}\.page)(?:\.tmp)?$/

/**
 * Disposable B+tree, never delivery evidence. Only the writer lock holder uses it. Every open
 * rebuilds from synced authoritative segments; an interrupted split/publication is disposable.
 * Pages hold at most 64 rows/1 MiB. Traversal retains page IDs, not ancestor page buffers.
 */
export class UsageMetadataIndex {
  private root: PageRef | undefined
  private sequence = 0
  private generation = randomUUID()
  private yieldedAt = performance.now()
  private transaction: { root: PageRef | undefined; created: number[]; retired: number[] } | undefined
  private cleanup: Cleanup | undefined
  constructor(
    private directory: string,
    private reserve: (bytes: number, control: boolean) => void,
    private release: (bytes: number) => void,
    private signal: AbortSignal,
  ) {}

  private async cooperate(cancel = true): Promise<void> {
    if (cancel) this.signal.throwIfAborted()
    if (performance.now() - this.yieldedAt >= 5) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (cancel) this.signal.throwIfAborted()
      this.yieldedAt = performance.now()
    }
  }

  async reset(): Promise<void> {
    // Closed, versioned names belong exclusively to this derived format. Read admission checks
    // owner/mode/link/type even for corrupt contents; unknown files are never removed here.
    for await (const name of usageNames(this.directory, this.signal)) {
      await this.cooperate()
      if (!owned.test(name)) continue
      const path = join(this.directory, name)
      readUsageLocation({ file: path, offset: 0, length: 0 })
      const bytes = lstatSync(path).size
      await removeUsageFile(path)
      this.release(bytes)
    }
    this.root = undefined
    this.transaction = this.cleanup = undefined
    this.sequence = 0
    this.generation = randomUUID()
  }

  begin(): void {
    if (this.transaction) throw usageFailure('usageIndexTransactionBusy')
    if (this.cleanup) throw usageFailure('usageIndexCleanupPending')
    this.transaction = { root: this.root, created: [], retired: [] }
  }
  async rollback(): Promise<void> {
    const transaction = this.transaction
    if (transaction) {
      // Restore trusted state before any cleanup can fail, without forgetting its candidates.
      this.root = transaction.root
      this.transaction = undefined
      this.cleanup = {
        ids: transaction.created,
        position: 0,
        temporary: true,
        durable: true,
        changed: false,
        bytes: undefined,
      }
    }
    await this.drainCleanup()
  }
  /** Bounded cleanup survives unlink/barrier errors and drains owned writes even after cancellation. */
  async drainCleanup(): Promise<void> {
    const cleanup = this.cleanup
    if (!cleanup) return
    const width = cleanup.temporary ? 2 : 1
    const pages = cleanup.ids.length * width
    while (cleanup.position < pages + (cleanup.temporary ? 1 : 0)) {
      await this.cooperate(false)
      const id = cleanup.ids[Math.floor(cleanup.position / width)]
      const path =
        cleanup.position >= pages
          ? join(this.directory, 'metadata-v1-root.tmp')
          : `${this.path(id as number)}${cleanup.temporary && cleanup.position % width ? '.tmp' : ''}`
      try {
        readUsageLocation({ file: path, offset: 0, length: 0 })
        cleanup.bytes ??= lstatSync(path).size
        cleanup.changed = true
        await removeUsageFiles([path], false)
      } catch (error) {
        if (!isMissing(error)) throw error
      }
      this.release(cleanup.bytes ?? 0)
      cleanup.bytes = undefined
      cleanup.position++
    }
    if (cleanup.durable && cleanup.changed) await syncDirectory(this.directory)
    this.cleanup = undefined
  }
  /** Reserve and sync publication bytes before the caller expands an authoritative journal. */
  async seal(control: boolean, publish = true): Promise<void> {
    if (!publish) return
    const path = join(this.directory, 'metadata-v1-root.tmp')
    this.writePrivate(path, { version: 1, generation: this.generation, root: this.root }, control, true)
  }
  async commit(publish = true): Promise<void> {
    const transaction = this.transaction
    if (!transaction) throw usageFailure('usageIndexTransactionMissing')
    if (publish) {
      const path = join(this.directory, 'metadata-v1-root')
      let size = 0
      try {
        readUsageLocation({ file: path, offset: 0, length: 0 })
        size = lstatSync(path).size
      } catch (error) {
        if (!isMissing(error)) throw error
      }
      await renameWriteThrough(`${path}.tmp`, path, { noFollow: true })
      this.release(size)
    }
    this.transaction = undefined
    // A published root stays published if retirement cleanup fails.
    this.cleanup = {
      ids: transaction.retired,
      position: 0,
      temporary: false,
      durable: publish,
      changed: false,
      bytes: undefined,
    }
    await this.drainCleanup()
  }

  private path(id: number): string {
    return join(this.directory, `metadata-v1-${String(id).padStart(10, '0')}.page`)
  }
  private read(reference: PageRef): Page {
    const id = reference.id
    this.signal.throwIfAborted()
    const bytes = readUsageFile(this.path(id))
    let page: StoredPage
    try {
      page = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw usageFailure('usageIndexCorrupt')
    }
    if (
      !page ||
      Object.keys(page).sort().join() !== 'digest,generation,id,leaf,rows,version' ||
      page.version !== 1 ||
      page.generation !== this.generation ||
      page.id !== id ||
      page.digest !== reference.digest ||
      typeof page.leaf !== 'boolean' ||
      !Array.isArray(page.rows) ||
      page.rows.length > 64 ||
      page.rows.some(
        (row, index) =>
          !Array.isArray(row) ||
          row.length !== 2 ||
          typeof row[0] !== 'string' ||
          (index > 0 && (page.rows[index - 1]?.[0] ?? '') >= row[0]) ||
          (!page.leaf && !this.isReference(row[1])),
      ) ||
      page.digest !== usageDigest(Buffer.from(JSON.stringify(this.payload(id, page))))
    )
      throw usageFailure('usageIndexCorrupt')
    return page
  }
  private isReference(value: unknown): value is PageRef {
    const reference = value as PageRef
    return (
      !!reference &&
      Object.keys(reference).sort().join() === 'digest,id' &&
      Number.isSafeInteger(reference.id) &&
      reference.id > 0 &&
      /^[0-9a-f]{64}$/.test(reference.digest)
    )
  }
  private payload(id: number, page: Page) {
    return { version: 1, generation: this.generation, id, leaf: page.leaf, rows: page.rows }
  }
  private pageBytes(id: number, page: Page): number {
    return Buffer.byteLength(JSON.stringify({ ...this.payload(id, page), digest: '0'.repeat(64) })) + 1
  }
  private async split(page: Page): Promise<Row[] | undefined> {
    const leftId = this.sequence + 1
    if (page.rows.length <= 64 && this.pageBytes(leftId, page) <= maximum) return undefined
    const leftHeader = this.pageBytes(leftId, { ...page, rows: [] })
    const rightHeader = this.pageBytes(leftId + 1, { ...page, rows: [] })
    let total = 0
    for (const row of page.rows) {
      await this.cooperate()
      total += Buffer.byteLength(JSON.stringify(row))
    }
    let prefix = 0,
      best = 0,
      distance = Infinity
    for (let count = 1; count < page.rows.length; count++) {
      await this.cooperate()
      prefix += Buffer.byteLength(JSON.stringify(page.rows[count - 1]))
      const remaining = page.rows.length - count
      const left = leftHeader + prefix + count - 1
      const right = rightHeader + total - prefix + remaining - 1
      if (count > 64 || remaining > 64 || left > maximum || right > maximum) continue
      if (Math.abs(left - right) < distance) {
        best = count
        distance = Math.abs(left - right)
      }
    }
    if (!best) throw usageFailure('usageIndexPageTooLarge')
    return page.rows.splice(best)
  }
  private writePrivate(path: string, value: unknown, control: boolean, durable = false): void {
    this.signal.throwIfAborted()
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`)
    if (bytes.length > maximum) throw usageFailure('usageIndexPageTooLarge')
    this.reserve(bytes.length, control)
    const fd = createPrivateFileSync(path)
    try {
      let offset = 0
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset)
      if (durable) fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    // COW page contents are disposable, including after a crash: every open rebuilds before use.
    // Only runtime root publication needs a barrier; authority segments always sync separately.
  }
  private async write(id: number, page: Page, control: boolean): Promise<PageRef> {
    const payload = this.payload(id, page)
    const digest = usageDigest(Buffer.from(JSON.stringify(payload)))
    this.writePrivate(this.path(id), { ...payload, digest }, control)
    return { id, digest }
  }
  private leaf(key: string, strict = false): { id: PageRef; page: Page; path: Step[] } | undefined {
    if (!this.root) return undefined
    let id = this.root
    const path: Step[] = []
    for (;;) {
      const page = this.read(id)
      if (page.leaf) return { id, page, path }
      let child = page.rows.findIndex(([upper]) => (strict ? upper > key : upper >= key))
      if (child < 0) {
        if (strict) return undefined
        child = page.rows.length - 1
      }
      const next = page.rows[child]?.[1]
      if (!this.isReference(next) || path.length >= 64) throw usageFailure('usageIndexCorrupt')
      path.push({ page: id, child })
      id = next
    }
  }
  get<T>(key: string): T | undefined {
    return this.leaf(key)?.page.rows.find(([id]) => id === key)?.[1] as T | undefined
  }
  /** One keyset item; the temporary page is released before the caller performs another lookup. */
  async next<T>(prefix: string, after = prefix): Promise<[string, T] | undefined> {
    let cursor = after
    for (;;) {
      const start = cursor
      await this.cooperate()
      const found = this.leaf(cursor, true)
      if (!found) return undefined
      for (const [key, value] of found.page.rows) {
        if (key <= cursor) continue
        if (!key.startsWith(prefix)) return undefined
        cursor = key
        if (value !== null) return [key, value as T]
      }
      const last = found.page.rows.at(-1)?.[0]
      if (!last || last <= start) return undefined
      cursor = last
    }
  }
  /** Inclusive indexed predecessor. Only bounded pages and ancestor references are retained. */
  async floor<T>(prefix: string, at: string): Promise<[string, T] | undefined> {
    let found = this.leaf(at)
    while (found) {
      await this.cooperate()
      for (let i = found.page.rows.length - 1; i >= 0; i--) {
        const row = found.page.rows[i]!
        if (row[0] > at) continue
        if (row[0] < prefix) return undefined
        if (row[0].startsWith(prefix) && row[1] !== null) return row as [string, T]
      }
      const path = found.path
      found = undefined
      while (path.length) {
        const parent = path.pop()!
        if (!parent.child) continue
        const page = this.read(parent.page),
          child = parent.child - 1
        let reference = page.rows[child]?.[1]
        if (!this.isReference(reference)) throw usageFailure('usageIndexCorrupt')
        path.push({ page: parent.page, child })
        for (;;) {
          const next = this.read(reference)
          if (next.leaf) {
            found = { id: reference, page: next, path }
            break
          }
          const last = next.rows.length - 1
          path.push({ page: reference, child: last })
          if (path.length > 64) throw usageFailure('usageIndexCorrupt')
          reference = next.rows[last]?.[1]
          if (!this.isReference(reference)) throw usageFailure('usageIndexCorrupt')
        }
        break
      }
    }
    return undefined
  }
  async set(key: string, value: unknown, control = true): Promise<void> {
    await this.cooperate()
    let found = this.leaf(key)
    if (!found) {
      const id = ++this.sequence
      this.transaction?.created.push(id)
      this.root = await this.write(id, { version: 1, leaf: true, rows: [[key, value]] }, control)
      return
    }
    let { id, page } = found
    const path = found.path
    found = undefined
    const current = page.rows.findIndex(([candidate]) => candidate === key)
    if (current >= 0) {
      if (JSON.stringify(page.rows[current]?.[1]) === JSON.stringify(value)) return
      page.rows[current] = [key, value]
    } else {
      page.rows.push([key, value])
      page.rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    }
    for (;;) {
      await this.cooperate()
      // A single bounded item is the only overflow staging beyond a normal 64-row page.
      const right = await this.split(page)
      const previous = id.id
      const number = ++this.sequence
      this.transaction?.created.push(number)
      this.transaction?.retired.push(previous)
      id = await this.write(number, page, control)
      const upper = page.rows.at(-1)?.[0]
      if (!upper) throw usageFailure('usageIndexCorrupt')
      let sibling: Row | undefined
      if (right) {
        const number = ++this.sequence
        this.transaction?.created.push(number)
        const reference = await this.write(number, { version: 1, leaf: page.leaf, rows: right }, control)
        sibling = [right.at(-1)?.[0] ?? '', reference]
      }
      const parent = path.pop()
      if (!parent) {
        if (sibling) {
          const number = ++this.sequence
          this.transaction?.created.push(number)
          this.root = await this.write(
            number,
            { version: 1, leaf: false, rows: [[upper, id], sibling] },
            control,
          )
        } else this.root = id
        return
      }
      const rows: Row[] = [[upper, id]]
      if (sibling) rows.push(sibling)
      id = parent.page
      page = this.read(id)
      page.rows.splice(parent.child, 1, ...rows)
    }
  }
}
