import type { DatabaseSync } from 'node:sqlite'
import { openPrivateArtifactDatabase } from '@agnes/host-artifacts/private-artifact-store'

const configuration = (dir: string) =>
  openPrivateArtifactDatabase(dir, 'context-transport-quota.db', 'Context transport quota')

/** Called by the supervisor before it admits workers. An old live permit pins its configuration. */
export function configureContextQuota(dir: string, maxConcurrent = 2): void {
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 1024)
    throw new RangeError('invalid context transport concurrency')
  const db = configuration(dir)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS quota (id INTEGER PRIMARY KEY CHECK(id=1), total INTEGER NOT NULL)')
    if (db.prepare('SELECT total FROM quota WHERE id=1').get()?.total !== maxConcurrent)
      db.prepare('INSERT INTO quota VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET total=excluded.total').run(
        maxConcurrent,
      )
  } finally {
    db.close()
  }
}

/** One OS-backed write lock per physical transport. Process death releases the descriptor.
 * Slot zero is available only to foreground work. Closing an AbortSignal never releases a slot. */
export function acquireContextTransport(dir: string, priority: 'background' | 'foreground'): () => void {
  const config = configuration(dir)
  let slot: DatabaseSync | undefined
  try {
    config.exec('BEGIN')
    const total = config.prepare('SELECT total FROM quota WHERE id=1').get()?.total
    if (typeof total !== 'number' || !Number.isInteger(total) || total < 1 || total > 1024)
      throw new Error('context transport quota unavailable')
    for (let i = priority === 'foreground' ? 0 : 1; i < total; i++) {
      slot = openPrivateArtifactDatabase(dir, `context-transport-${i}.db`, 'Context transport slot')
      try {
        slot.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
        return () => {
          if (!slot) return
          try {
            slot.close()
          } finally {
            slot = undefined
            config.close()
          }
        }
      } catch (error) {
        slot.close()
        slot = undefined
        if ((error as { errcode?: number }).errcode !== 5) throw error
      }
    }
    throw Object.assign(new Error('skipped-busy'), { code: 'skipped-busy' })
  } catch (error) {
    config.close()
    throw error
  }
}

// Keep the SQLite descriptors strongly reachable even when a failed transport abandons
// its promise. An unproven drain can only be recovered by the owning process exiting.
const inFlight = new Set<() => void>()

/** The paid-effect gate reserves before its ledger write. Once the provider takes ownership, only
 * its dispatcher drain releases that permit, even if the effect cancels first. */
export function contextTransportQuota(dir: string) {
  type Provider = import('@agnes/core').Provider
  const reservations = new Map<string, () => void>()
  return {
    async sideCallQuota(attempt: { attemptId: string }) {
      if (reservations.has(attempt.attemptId)) throw new Error('duplicate physical attempt')
      const release = acquireContextTransport(dir, 'background')
      reservations.set(attempt.attemptId, release)
      return () => {
        if (reservations.get(attempt.attemptId) === release) {
          reservations.delete(attempt.attemptId)
          release()
        }
      }
    },
    provider(source: Provider): Provider {
      return new Proxy(source, {
        get(target, key) {
          if (key !== 'infer') {
            const v = Reflect.get(target, key, target)
            return typeof v === 'function' ? v.bind(target) : v
          }
          return async function* (
            wire: Parameters<Provider['infer']>[0],
            options: Parameters<Provider['infer']>[1],
          ) {
            if (!target.physicalSendGate || !options.beforePhysicalSend)
              throw new Error('physical admission unavailable')
            let closed = false
            let busy: unknown
            try {
              const stream = target.infer(wire, {
                ...options,
                beforePhysicalSend: async (attempt, transport) => {
                  const drained = transport?.drained
                  if (closed || !(drained instanceof Promise))
                    throw new Error('physical drain proof unavailable')
                  let ended = false
                  void drained.then(
                    () => {
                      ended = true
                    },
                    () => {
                      ended = true
                    },
                  )
                  try {
                    const check = await options.beforePhysicalSend!(attempt, transport)
                    if (closed || ended || options.signal.aborted)
                      throw new Error('physical transport cancelled')
                    const release =
                      reservations.get(attempt.attemptId) ?? acquireContextTransport(dir, 'foreground')
                    reservations.delete(attempt.attemptId)
                    inFlight.add(release)
                    void drained.then(
                      () => {
                        release()
                        inFlight.delete(release)
                      },
                      () => undefined,
                    )
                    return () => {
                      if (closed || ended || options.signal.aborted)
                        throw new Error('physical transport cancelled')
                      check?.()
                    }
                  } catch (error) {
                    if ((error as { code?: string })?.code === 'skipped-busy') busy = error
                    throw error
                  }
                },
              })
              for await (const event of stream) {
                if (busy) throw busy
                yield event
              }
              if (busy) throw busy
            } finally {
              closed = true
            }
          }
        },
      })
    },
  }
}
