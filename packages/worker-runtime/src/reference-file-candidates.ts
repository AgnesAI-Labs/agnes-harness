import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { setImmediate } from 'node:timers/promises'
import { ripgrepPath } from '@agnes/base'
import { normalizeWorkspacePath } from './workspace-files.js'

const MAX_CANDIDATE_BYTES = 32 * 1024 * 1024
const DECODE_BATCH_BYTES = 256 * 1024
const HEAP_BATCH_SIZE = 1024

type RankedPath = { id: string; rank: number; order: number }

function rankPath(path: string, wanted: string): number | undefined {
  const name = path.toLowerCase()
  let at = -1
  let score = name.length
  for (const char of wanted) {
    const next = name.indexOf(char, at + 1)
    if (next < 0) return undefined
    score += next - at - 1
    at = next
  }
  if (name.includes(wanted)) score -= 1000
  return score
}

export function fuzzyRank(path: string, query: string): number | undefined {
  return rankPath(path, query.toLowerCase().trim())
}

function comparePaths(left: RankedPath, right: RankedPath): number {
  // Preserve enumeration order for distinct paths with equivalent collation keys.
  return left.rank - right.rank || left.id.localeCompare(right.id) || left.order - right.order
}

function siftDown(paths: RankedPath[], index: number, path: RankedPath): void {
  while (true) {
    let child = 2 * index + 1
    const left = paths[child]
    if (!left) break
    const right = paths[child + 1]
    let next = left
    if (right && comparePaths(right, left) < 0) {
      child += 1
      next = right
    }
    if (comparePaths(path, next) <= 0) break
    paths[index] = next
    index = child
  }
  paths[index] = path
}

/** Heapify once and rank only as far as current authorization requires. */
async function* orderedPaths(paths: RankedPath[], signal: AbortSignal) {
  const lastParent = Math.floor(paths.length / 2) - 1
  for (let index = lastParent; index >= 0; index -= 1) {
    if (index !== lastParent && (index + 1) % HEAP_BATCH_SIZE === 0) {
      await setImmediate()
      signal.throwIfAborted()
    }
    const path = paths[index]
    if (path) siftDown(paths, index, path)
  }
  const seen = new Set<string>()
  while (paths[0]) {
    if ((paths.length + 1) % HEAP_BATCH_SIZE === 0) await setImmediate()
    signal.throwIfAborted()
    const first = paths[0]
    const last = paths.pop()
    if (last && paths.length) siftDown(paths, 0, last)
    if (seen.has(first.id)) continue
    seen.add(first.id)
    yield first.id
  }
}

/** Ripgrep lists names only. The caller authorizes the root before and after enumeration. */
export async function referenceFileCandidates(root: string, query: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const wanted = query.toLowerCase().trim()
  // Preserve ripgrep's ignore rules in addition to the authoritative AGH checks.
  const child = spawn(ripgrepPath(), ['--files', '--hidden', '--null', '--', '.'], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let spawnError: Error | undefined
  let stderr = ''
  child.once('error', (error) => {
    spawnError = error
  })
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(0, 2048)
  })
  const stop = () => child.kill()
  signal.addEventListener('abort', stop, { once: true })
  const decoder = new StringDecoder('utf8')
  const ranked: RankedPath[] = []
  let partial = ''
  let size = 0
  let batchBytes = 0
  let truncated = false
  let limitReached = false
  let code: number | null
  try {
    for await (const chunk of child.stdout) {
      signal.throwIfAborted()
      const remaining = MAX_CANDIDATE_BYTES - size
      limitReached = chunk.length > remaining
      if (limitReached) stop()
      const bytes: Buffer = limitReached ? chunk.subarray(0, remaining) : chunk
      size += bytes.length
      batchBytes += bytes.length
      const records = partial + decoder.write(bytes)
      let start = 0
      for (let end = records.indexOf('\0'); end >= 0; end = records.indexOf('\0', start)) {
        const name = records.slice(start, end)
        start = end + 1
        let id: string
        try {
          id = normalizeWorkspacePath(name)
        } catch {
          truncated = true
          continue
        }
        const rank = id ? rankPath(id, wanted) : undefined
        if (rank !== undefined) ranked.push({ id, rank, order: ranked.length })
      }
      partial = records.slice(start)
      if (limitReached) break
      if (batchBytes >= DECODE_BATCH_BYTES) {
        batchBytes = 0
        await setImmediate()
      }
    }
  } finally {
    if (!child.stdout.readableEnded && child.exitCode === null && child.signalCode === null && !child.killed)
      stop()
    code = await closed
    signal.removeEventListener('abort', stop)
    signal.throwIfAborted()
  }
  if (spawnError) throw spawnError
  if (!limitReached && (code === null || code > 1 || stderr)) {
    if (size === 0) throw new Error(`Reference file enumeration failed: ${stderr || code}`)
    truncated = true
  }
  return { paths: orderedPaths(ranked, signal), truncated: truncated || limitReached }
}
