import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { createPrivateFileSync, syncDirectory } from '@agnes/system-node'
import {
  isMissing,
  readUsageFile,
  readUsageLocation,
  removeUsageFiles,
  usageDigest,
  usageFailure,
  usageNames,
} from './usage-journal.js'

/** Leaves hold JSON value text; internal nodes hold child node IDs. Upper keys are exact maxima. */
type Node = {
  readonly id: number
  readonly leaf: boolean
  keys: string[]
  values: string[]
  children: number[]
  bytes: number
  dirty: boolean
  /** Recency stamp; eviction takes pages in stamp order, least recently used first. */
  used: number
}
type Saved = Pick<Node, 'keys' | 'values' | 'children' | 'bytes' | 'dirty'>
type Spill = { file: number; digest: string; size: number }
type Step = { node: Node; index: number }
const rows = 64
const maximum = 1024 * 1024
/** Conservative bound on the page header around the rows of one serialized page. */
const header = 256
const resident = 4 * 1024 * 1024
const owned = /^(?:metadata-v1-(?:root|[0-9]{10}\.page)|projection-v1-[0-9]{10}\.page)(?:\.tmp)?$/
const corrupt = () => usageFailure('usageIndexCorrupt')
// A key of printable ASCII other than a quote or backslash serializes as itself between quotes.
const plainKey = /^[\x20\x21\x23-\x5b\x5d-\x7e]*$/
const keyBytes = (key: string) =>
  plainKey.test(key) ? key.length + 2 : Buffer.byteLength(JSON.stringify(key))
const leafBytes = (key: string, value: string) => keyBytes(key) + Buffer.byteLength(value) + 4
const childBytes = (key: string, child: number) => keyBytes(key) + String(child).length + 4
const rowBytes = (node: Node, index: number) =>
  node.leaf
    ? leafBytes(node.keys[index]!, node.values[index]!)
    : childBytes(node.keys[index]!, node.children[index]!)
/** First index whose key is >= key (or > key when strict). */
function search(keys: readonly string[], key: string, strict: boolean): number {
  let low = 0,
    high = keys.length
  while (low < high) {
    const middle = (low + high) >>> 1
    const candidate = keys[middle]!
    if (candidate < key || (strict && candidate === key)) low = middle + 1
    else high = middle
  }
  return low
}

/**
 * Disposable projection B+tree whose pages stay in memory up to a fixed resident bound. Every
 * open resets it and the owner rebuilds from verified source, so no root is published and no
 * surviving file is trusted. Above the bound, least recently used pages are deflated into private
 * files whose length and digest stay in memory; a page is accepted back only on an exact match.
 * Spill bytes are reserved against the shared quota before they are written. Each transaction
 * keeps an undo snapshot of the pages it changes; rollback restores them.
 */
export class ResidentUsageIndex {
  private root: number | undefined
  private nodes = 0
  private files = 0
  private generation = randomUUID()
  private yieldedAt = performance.now()
  private readonly pages = new Map<number, Node>()
  private clock = 0
  private bytes = 0
  private readonly spilled = new Map<number, Spill>()
  private stale: Spill[] = []
  private transaction:
    | { root: number | undefined; nodes: number; saved: Map<Node, Saved>; created: Set<number> }
    | undefined
  constructor(
    private readonly directory: string,
    private readonly reserve: (bytes: number, control: boolean) => void,
    private readonly release: (bytes: number) => void,
    private readonly signal: AbortSignal,
    private readonly limit = resident,
  ) {}

  /** Page bytes currently held in memory. */
  get residentBytes(): number {
    return this.bytes
  }

  private async cooperate(cancel = true): Promise<void> {
    if (cancel) this.signal.throwIfAborted()
    if (performance.now() - this.yieldedAt >= 5) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (cancel) this.signal.throwIfAborted()
      this.yieldedAt = performance.now()
    }
  }

  async reset(): Promise<void> {
    if (this.transaction) throw usageFailure('usageIndexTransactionBusy')
    // Closed, versioned names belong exclusively to derived formats, including earlier page
    // layouts. Read admission checks owner/mode/link/type; unknown files are never removed.
    let removed = false
    for await (const name of usageNames(this.directory, this.signal)) {
      await this.cooperate()
      if (!owned.test(name)) continue
      const path = join(this.directory, name)
      readUsageLocation({ file: path, offset: 0, length: 0 })
      const bytes = lstatSync(path).size
      await removeUsageFiles([path], false)
      this.release(bytes)
      removed = true
    }
    if (removed) await syncDirectory(this.directory)
    this.pages.clear()
    this.spilled.clear()
    this.stale = []
    this.bytes = this.nodes = this.files = 0
    this.root = undefined
    this.generation = randomUUID()
  }

  /**
   * Drains earlier cleanup and enforces the resident bound before any mutation can start. Spill
   * bytes are reserved like the caller's own work (`control` may use the control reserve).
   */
  async begin(control = false): Promise<void> {
    if (this.transaction) throw usageFailure('usageIndexTransactionBusy')
    await this.drainCleanup()
    await this.evict(control)
    this.transaction = { root: this.root, nodes: this.nodes, saved: new Map(), created: new Set() }
  }
  commit(): void {
    const transaction = this.transaction
    if (!transaction) throw usageFailure('usageIndexTransactionMissing')
    this.transaction = undefined
    // A changed page's earlier spill file is superseded; the next transaction or close unlinks it.
    for (const node of transaction.saved.keys()) {
      const spill = this.spilled.get(node.id)
      if (node.dirty && spill) {
        this.spilled.delete(node.id)
        this.stale.push(spill)
      }
    }
  }
  async rollback(): Promise<void> {
    const transaction = this.transaction
    if (transaction) {
      this.transaction = undefined
      for (const id of transaction.created) {
        const node = this.pages.get(id)
        if (!node) continue
        this.pages.delete(id)
        this.bytes -= header + node.bytes
      }
      for (const [node, saved] of transaction.saved) {
        this.bytes += saved.bytes - node.bytes
        Object.assign(node, saved)
      }
      this.root = transaction.root
      this.nodes = transaction.nodes
    }
    await this.drainCleanup()
  }
  /**
   * Unlinks superseded or interrupted spill files and releases the bytes they actually hold; a
   * failure keeps the rest for a later retry.
   */
  async drainCleanup(): Promise<void> {
    while (this.stale.length) {
      await this.cooperate(false)
      const path = this.path(this.stale[0]!.file)
      let bytes = 0
      try {
        bytes = lstatSync(path).size
        await removeUsageFiles([path], false)
      } catch (error) {
        if (!isMissing(error)) throw error
        bytes = 0
      }
      this.stale.shift()
      this.release(bytes)
    }
  }

  private path(file: number): string {
    return join(this.directory, `projection-v1-${String(file).padStart(10, '0')}.page`)
  }
  private admit(node: Node): void {
    node.used = ++this.clock
    this.pages.set(node.id, node)
    this.bytes += header + node.bytes
  }
  /** Resident pages, least recently used first. */
  private byRecency(): Node[] {
    return [...this.pages.values()].sort((a, b) => a.used - b.used)
  }
  private drop(node: Node): void {
    this.pages.delete(node.id)
    this.bytes -= header + node.bytes
  }
  /** Spills least recently used pages until memory is back under the bound. */
  private async evict(control: boolean): Promise<void> {
    if (this.bytes <= this.limit) return
    const target = this.limit - (this.limit >> 4)
    for (const node of this.byRecency()) {
      if (this.bytes <= target) break
      await this.cooperate()
      if (node.dirty) this.spill(node, control)
      this.drop(node)
    }
  }
  /** Outside a transaction, read paths only forget clean pages; spilling waits for begin(). */
  private trim(): void {
    if (this.transaction || this.bytes <= this.limit) return
    for (const node of this.byRecency()) {
      if (this.bytes <= this.limit) break
      if (!node.dirty) this.drop(node)
    }
  }
  private spill(node: Node, control: boolean): void {
    this.signal.throwIfAborted()
    const file = ++this.files
    const encoded = node.keys.map(
      (key, index) =>
        `[${JSON.stringify(key)},${node.leaf ? node.values[index] : String(node.children[index])}]`,
    )
    const payload = `{"version":1,"generation":"${this.generation}","file":${file},"node":${node.id},"leaf":${node.leaf},"rows":[${encoded.join(',')}]}`
    const bytes = deflateRawSync(Buffer.from(payload), { level: 1 })
    this.reserve(bytes.length, control)
    let fd: number
    try {
      fd = createPrivateFileSync(this.path(file))
    } catch (error) {
      this.release(bytes.length)
      throw error
    }
    const spill = { file, digest: usageDigest(bytes), size: bytes.length }
    let offset = 0
    try {
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset)
    } catch (error) {
      // The owned partial file keeps its written bytes charged until cleanup unlinks it.
      this.release(bytes.length - offset)
      this.stale.push(spill)
      throw error
    } finally {
      closeSync(fd)
    }
    this.spilled.set(node.id, spill)
    node.dirty = false
  }
  private load(id: number): Node {
    const cached = this.pages.get(id)
    if (cached) {
      cached.used = ++this.clock
      return cached
    }
    this.signal.throwIfAborted()
    const spill = this.spilled.get(id)
    if (!spill) throw corrupt()
    const bytes = readUsageFile(this.path(spill.file), maximum + 64 * 1024)
    if (bytes.length !== spill.size || usageDigest(bytes) !== spill.digest) throw corrupt()
    let page: { version: 1; generation: string; file: number; node: number; leaf: boolean; rows: unknown[] }
    try {
      page = JSON.parse(inflateRawSync(bytes, { maxOutputLength: maximum }).toString('utf8'))
    } catch {
      throw corrupt()
    }
    if (
      !page ||
      Object.keys(page).join() !== 'version,generation,file,node,leaf,rows' ||
      page.version !== 1 ||
      page.generation !== this.generation ||
      page.file !== spill.file ||
      page.node !== id ||
      typeof page.leaf !== 'boolean' ||
      !Array.isArray(page.rows) ||
      !page.rows.length ||
      page.rows.length > rows
    )
      throw corrupt()
    const node: Node = {
      id,
      leaf: page.leaf,
      keys: [],
      values: [],
      children: [],
      bytes: 0,
      dirty: false,
      used: 0,
    }
    for (const row of page.rows) {
      if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string') throw corrupt()
      if (node.keys.length && (node.keys.at(-1) as string) >= row[0]) throw corrupt()
      node.keys.push(row[0])
      if (node.leaf) node.values.push(JSON.stringify(row[1]))
      else if (Number.isSafeInteger(row[1]) && row[1] > 0) node.children.push(row[1])
      else throw corrupt()
      node.bytes += rowBytes(node, node.keys.length - 1)
    }
    this.admit(node)
    this.trim()
    return node
  }
  private create(leaf: boolean, keys: string[], values: string[], children: number[]): Node {
    const node: Node = { id: ++this.nodes, leaf, keys, values, children, bytes: 0, dirty: true, used: 0 }
    for (let index = 0; index < keys.length; index++) node.bytes += rowBytes(node, index)
    this.transaction?.created.add(node.id)
    this.admit(node)
    return node
  }
  /** Records the page's state before its first change in this transaction. */
  private change(node: Node, bytes: number): void {
    const transaction = this.transaction
    if (transaction && !transaction.created.has(node.id) && !transaction.saved.has(node))
      transaction.saved.set(node, {
        keys: node.keys.slice(),
        values: node.values.slice(),
        children: node.children.slice(),
        bytes: node.bytes,
        dirty: node.dirty,
      })
    node.dirty = true
    this.bytes += bytes - node.bytes
    node.bytes = bytes
  }
  /** Leaf for key (first leaf whose upper key is >= key, or > key when strict). */
  private descend(key: string, strict: boolean, path?: Step[]): Node | undefined {
    if (this.root === undefined) return undefined
    let node = this.load(this.root)
    for (let depth = 0; !node.leaf; depth++) {
      let index = search(node.keys, key, strict)
      if (index === node.keys.length) {
        if (strict) return undefined
        index--
      }
      if (depth >= 64) throw corrupt()
      path?.push({ node, index })
      node = this.load(node.children[index]!)
    }
    return node
  }
  /** Whether `key` currently holds exactly this JSON value text. */
  holds(key: string, text: string): boolean {
    const node = this.descend(key, false)
    if (!node) return false
    const index = search(node.keys, key, false)
    return node.keys[index] === key && node.values[index] === text
  }
  get<T>(key: string): T | undefined {
    const node = this.descend(key, false)
    if (!node) return undefined
    const index = search(node.keys, key, false)
    return node.keys[index] === key ? (JSON.parse(node.values[index]!) as T) : undefined
  }
  /** One keyset item after `after` within `prefix`, skipping null tombstones. */
  async next<T>(prefix: string, after = prefix): Promise<[string, T] | undefined> {
    let cursor = after
    for (;;) {
      await this.cooperate()
      const node = this.descend(cursor, true)
      if (!node) return undefined
      for (let index = search(node.keys, cursor, true); index < node.keys.length; index++) {
        const key = node.keys[index]!
        if (!key.startsWith(prefix)) return undefined
        if (node.values[index] !== 'null') return [key, JSON.parse(node.values[index]!) as T]
      }
      const last = node.keys.at(-1)
      if (!last || last <= cursor) return undefined
      cursor = last
    }
  }
  /** Inclusive indexed predecessor within `prefix`, skipping null tombstones. */
  async floor<T>(prefix: string, at: string): Promise<[string, T] | undefined> {
    const path: Step[] = []
    let node = this.descend(at, false, path),
      start = node ? search(node.keys, at, true) : 0
    while (node) {
      await this.cooperate()
      for (let index = start - 1; index >= 0; index--) {
        const key = node.keys[index]!
        if (key < prefix) return undefined
        if (key.startsWith(prefix) && node.values[index] !== 'null')
          return [key, JSON.parse(node.values[index]!) as T]
      }
      node = undefined
      while (path.length) {
        const step = path.pop()!
        if (!step.index) continue
        path.push({ node: step.node, index: step.index - 1 })
        let child = this.load(step.node.children[step.index - 1]!)
        while (!child.leaf) {
          if (path.length >= 64) throw corrupt()
          path.push({ node: child, index: child.keys.length - 1 })
          child = this.load(child.children[child.keys.length - 1]!)
        }
        node = child
        start = child.keys.length
        break
      }
    }
    return undefined
  }
  async set(key: string, value: unknown): Promise<void> {
    if (!this.transaction) throw usageFailure('usageIndexTransactionMissing')
    await this.cooperate()
    const text = JSON.stringify(value) ?? 'null',
      size = leafBytes(key, text)
    // A single bounded item is the only overflow staging beyond a normal 64-row page.
    if (header + size > maximum) throw usageFailure('usageIndexPageTooLarge')
    if (this.root === undefined) {
      this.root = this.create(true, [key], [text], []).id
      return
    }
    const path: Step[] = []
    let node = this.descend(key, false, path)!
    const index = search(node.keys, key, false)
    if (node.keys[index] === key) {
      const previous = node.values[index]!
      if (previous === text) return
      this.change(node, node.bytes + size - leafBytes(key, previous))
      node.values[index] = text
    } else {
      this.change(node, node.bytes + size)
      node.keys.splice(index, 0, key)
      node.values.splice(index, 0, text)
    }
    for (;;) {
      const right = this.split(node),
        upper = node.keys.at(-1)!,
        step = path.pop()
      if (!step) {
        if (right) this.root = this.create(false, [upper, right.keys.at(-1)!], [], [node.id, right.id]).id
        return
      }
      const parent = step.node
      if (!right && parent.keys[step.index] === upper) return
      let bytes = parent.bytes - childBytes(parent.keys[step.index]!, node.id) + childBytes(upper, node.id)
      if (right) bytes += childBytes(right.keys.at(-1)!, right.id)
      this.change(parent, bytes)
      parent.keys[step.index] = upper
      if (right) {
        parent.keys.splice(step.index + 1, 0, right.keys.at(-1)!)
        parent.children.splice(step.index + 1, 0, right.id)
      }
      node = parent
    }
  }
  /** Splits an overfull page by actual row bytes; the right half becomes a new page. */
  private split(node: Node): Node | undefined {
    if (node.keys.length <= rows && header + node.bytes <= maximum) return undefined
    const sizes = node.keys.map((_, index) => rowBytes(node, index)),
      total = sizes.reduce((sum, size) => sum + size, 0)
    let prefix = 0,
      best = 0,
      left = 0,
      distance = Infinity
    for (let count = 1; count < sizes.length; count++) {
      prefix += sizes[count - 1]!
      const remaining = sizes.length - count
      if (count > rows || remaining > rows || header + prefix > maximum || header + total - prefix > maximum)
        continue
      if (Math.abs(total - 2 * prefix) < distance) {
        best = count
        left = prefix
        distance = Math.abs(total - 2 * prefix)
      }
    }
    if (!best) throw usageFailure('usageIndexPageTooLarge')
    this.change(node, left)
    return this.create(
      node.leaf,
      node.keys.splice(best),
      node.leaf ? node.values.splice(best) : [],
      node.leaf ? [] : node.children.splice(best),
    )
  }
}
