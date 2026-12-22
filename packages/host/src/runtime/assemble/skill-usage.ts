import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withConfigurationLock } from '@agnes/host-common/configuration-lock'
import { replaceFileAtomicSync } from '@agnes/system-node'

type Usage = Readonly<{ useCount: number; firstSeenAtMs: number; lastUsedAtMs?: number }>
type Budget = { contextWindow: number; reference: { at: number } }
const maxBytes = 4 * 1024 * 1024
const hash = (id: string) => createHash('sha256').update(id).digest('hex')
const valid = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

function read(file: string): Map<string, Usage> {
  let fd: number
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
    throw e
  }
  try {
    const st = fstatSync(fd)
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      st.size > maxBytes ||
      (process.getuid && st.uid !== process.getuid())
    )
      throw new Error('Invalid skill usage file')
    const data: unknown = JSON.parse(readFileSync(fd, 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid skill usage map')
    const out = new Map<string, Usage>()
    for (const [key, entry] of Object.entries(data)) {
      if (
        !/^[0-9a-f]{64}$/.test(key) ||
        !valid(entry?.firstSeenAtMs) ||
        !valid(entry.useCount) ||
        (entry.lastUsedAtMs !== undefined && !valid(entry.lastUsedAtMs))
      )
        throw new Error('Invalid skill usage record')
      const { firstSeenAtMs, useCount, lastUsedAtMs } = entry
      out.set(
        key,
        Object.freeze({ firstSeenAtMs, useCount, ...(lastUsedAtMs === undefined ? {} : { lastUsedAtMs }) }),
      )
    }
    return out
  } finally {
    closeSync(fd)
  }
}

// Keep only opaque resource identities and aggregate counters under the
// private data directory. No session facts, paths, skill bodies or tool inputs.
// The existing transaction lock serializes writers across local workers.
export function createSkillUsage(dataDir: string, clock: () => number) {
  const file = join(dataDir, 'skill-usage.json')
  const snapshots = new WeakMap<object, Map<string, Usage | undefined>>()
  async function update(keys: string[], used = false) {
    try {
      const change = async () => {
        const values = read(file),
          now = clock()
        let changed = false
        for (const key of keys) {
          const last = values.get(key)
          if (last && !used) continue
          const firstSeenAtMs = last?.firstSeenAtMs ?? now
          values.set(
            key,
            Object.freeze(
              used
                ? { firstSeenAtMs, useCount: (last?.useCount ?? 0) + 1, lastUsedAtMs: now }
                : { firstSeenAtMs, useCount: 0 },
            ),
          )
          changed = true
        }
        if (changed) {
          const text = JSON.stringify(Object.fromEntries(values))
          if (Buffer.byteLength(text) <= maxBytes) replaceFileAtomicSync(file, text)
        }
        return values
      }
      if (!used) {
        const existing = read(file)
        if (keys.every((key) => existing.has(key))) return existing
      }
      return await withConfigurationLock(file + '.lock.sqlite', change, { timeoutMs: 250 })
    } catch {
      // Statistics are optional. Read-only homes, lock contention and corrupt
      // state must never prevent discovery or invalidate a successful read.
      return new Map<string, Usage>()
    }
  }
  return {
    async used(resourceId: string) {
      await update([hash(resourceId)], true)
    },
    async catalog({ reference, contextWindow }: Budget, visible: readonly string[]) {
      let snapshot = snapshots.get(reference)
      if (!snapshot) {
        snapshot = new Map()
        snapshots.set(reference, snapshot)
      }
      const missing = visible.filter((id) => !snapshot.has(id))
      if (missing.length) {
        const values = await update(missing.map(hash))
        for (const id of missing) if (!snapshot.has(id)) snapshot.set(id, values.get(hash(id)))
      }
      const allowed = new Set(visible)
      return {
        contextWindow,
        now: reference.at,
        usage: (id: string) => (allowed.has(id) ? snapshot.get(id) : undefined),
      }
    },
  }
}
