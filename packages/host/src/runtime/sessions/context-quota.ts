import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { openPrivateArtifactDatabase } from '@agnes/host-artifacts/private-artifact-store'

const DEFAULT_CONTEXT_MAX_CONCURRENT = 16
const FOREGROUND_RETRY_MIN_MS = 25
const FOREGROUND_RETRY_MAX_MS = 250
const FOREGROUND_WAIT_TIMEOUT_MS = 60_000

const slotWaiters = new Map<string, Set<() => void>>()
const waiterKey = (dir: string) => resolve(dir)

function notifySlotWaiter(dir: string): void {
  const key = waiterKey(dir)
  const waiters = slotWaiters.get(key)
  if (!waiters || waiters.size === 0) return
  const next = waiters.values().next().value
  if (!next) return
  waiters.delete(next)
  if (waiters.size === 0) slotWaiters.delete(key)
  next()
}

function isSkippedBusy(error: unknown): boolean {
  return (error as { code?: string })?.code === 'skipped-busy'
}

const configuration = (dir: string) =>
  openPrivateArtifactDatabase(dir, 'context-transport-quota.db', 'Context transport quota')

/** Called by the supervisor before it admits workers. An old live permit pins its configuration. */
export function configureContextQuota(dir: string, maxConcurrent = DEFAULT_CONTEXT_MAX_CONCURRENT): void {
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
            try {
              config.close()
            } finally {
              notifySlotWaiter(dir)
            }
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

/** Waits for a foreground transport slot on contention without leaking permits or listeners on cancel. */
async function acquireForegroundTransport(
  dir: string,
  opts: {
    isCancelled: () => boolean
    drained: Promise<void>
    signals: readonly (AbortSignal | undefined)[]
    onClose: Set<() => void>
    maxWaitMs?: number
  },
): Promise<() => void> {
  const { isCancelled, drained, signals, onClose, maxWaitMs = FOREGROUND_WAIT_TIMEOUT_MS } = opts
  if (isCancelled()) throw new Error('physical transport cancelled')
  let lastBusy: unknown
  try {
    return acquireContextTransport(dir, 'foreground')
  } catch (error) {
    if (!isSkippedBusy(error)) throw error
    lastBusy = error
  }

  let wakeCurrent: ((reason: 'release' | 'timer' | 'cancelled') => void) | undefined
  let done = false
  const onCancel = () => wakeCurrent?.('cancelled')
  const attachedSignals: AbortSignal[] = []
  try {
    for (const signal of signals) {
      if (!signal || attachedSignals.includes(signal)) continue
      if (signal.aborted) throw new Error('physical transport cancelled')
      signal.addEventListener('abort', onCancel, { once: true })
      attachedSignals.push(signal)
    }
    onClose.add(onCancel)
    void drained.then(
      () => {
        if (!done) onCancel()
      },
      () => {
        if (!done) onCancel()
      },
    )

    const deadline = performance.now() + maxWaitMs
    let backoffMs = FOREGROUND_RETRY_MIN_MS
    for (;;) {
      if (isCancelled()) throw new Error('physical transport cancelled')
      const remainingMs = deadline - performance.now()
      if (remainingMs <= 0) throw lastBusy
      const jitter = 0.75 + Math.random() * 0.5
      const delayMs = Math.max(
        1,
        Math.min(remainingMs, FOREGROUND_RETRY_MAX_MS, Math.round(backoffMs * jitter)),
      )
      const reason = await new Promise<'release' | 'timer' | 'cancelled'>((resolve) => {
        if (isCancelled()) {
          resolve('cancelled')
          return
        }
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = (why: 'release' | 'timer' | 'cancelled') => {
          if (settled) return
          settled = true
          if (wakeCurrent === finish) wakeCurrent = undefined
          if (timer !== undefined) clearTimeout(timer)
          const key = waiterKey(dir)
          const waiters = slotWaiters.get(key)
          if (waiters) {
            waiters.delete(onRelease)
            if (waiters.size === 0) slotWaiters.delete(key)
          }
          resolve(why)
        }
        const onRelease = () => finish('release')
        wakeCurrent = finish
        const key = waiterKey(dir)
        let waiters = slotWaiters.get(key)
        if (!waiters) {
          waiters = new Set()
          slotWaiters.set(key, waiters)
        }
        waiters.add(onRelease)
        timer = setTimeout(() => finish('timer'), delayMs)
      })
      if (isCancelled()) {
        if (reason === 'release') notifySlotWaiter(dir)
        throw new Error('physical transport cancelled')
      }
      try {
        const release = acquireContextTransport(dir, 'foreground')
        if (isCancelled()) {
          release()
          throw new Error('physical transport cancelled')
        }
        return release
      } catch (error) {
        if (!isSkippedBusy(error)) throw error
        lastBusy = error
        backoffMs = Math.min(FOREGROUND_RETRY_MAX_MS, backoffMs * 2)
      }
    }
  } finally {
    done = true
    wakeCurrent = undefined
    onClose.delete(onCancel)
    for (const signal of attachedSignals) signal.removeEventListener('abort', onCancel)
  }
}

/** Raw counters survive a writer close even when the dispatcher delivers its terminal later. */
function receiptStore(dir: string) {
  const open = () => {
    const db = openPrivateArtifactDatabase(dir, 'context-compaction-receipts.db', 'Compaction receipt spool')
    db.exec(
      `CREATE TABLE IF NOT EXISTS receipts(owner TEXT, effect TEXT, attempt TEXT, receipt TEXT NOT NULL, PRIMARY KEY(owner,effect,attempt));
       CREATE TABLE IF NOT EXISTS receipt_watermarks(owner TEXT PRIMARY KEY, revision INTEGER NOT NULL);
       CREATE TRIGGER IF NOT EXISTS receipt_insert AFTER INSERT ON receipts BEGIN
         INSERT INTO receipt_watermarks VALUES (NEW.owner, 1)
         ON CONFLICT(owner) DO UPDATE SET revision=revision+1;
       END;`,
    )
    return db
  }
  return {
    keepReceipt(owner: string, effect: string, attempt: string, receipt: string) {
      const db = open()
      try {
        const result = db
          .prepare(`INSERT INTO receipts VALUES (?,?,?,?)
          ON CONFLICT(owner,effect,attempt) DO UPDATE SET receipt=excluded.receipt
          WHERE receipts.receipt=excluded.receipt`)
          .run(owner, effect, attempt, receipt)
        if (!result.changes) throw new Error('conflicting physical receipt')
      } finally {
        db.close()
      }
    },
    receiptWatermark(owner: string) {
      const db = open()
      try {
        return Number(
          db.prepare('SELECT revision FROM receipt_watermarks WHERE owner=?').get(owner)?.revision ?? 0,
        )
      } finally {
        db.close()
      }
    },
    pendingReceiptEffects(owner: string) {
      const db = open()
      try {
        return db
          .prepare('SELECT DISTINCT effect FROM receipts WHERE owner=?')
          .all(owner)
          .map((r) => String(r.effect))
      } finally {
        db.close()
      }
    },
    readReceipts(owner: string, effect: string) {
      const db = open()
      try {
        return db
          .prepare('SELECT receipt FROM receipts WHERE owner=? AND effect=?')
          .all(owner, effect)
          .map((r) => String(r.receipt))
      } finally {
        db.close()
      }
    },
    ackReceipt(owner: string, effect: string, attempt: string, receipt?: string) {
      const db = open()
      try {
        db.prepare(
          'DELETE FROM receipts WHERE owner=? AND effect=? AND attempt=? AND (? IS NULL OR receipt=?)',
        ).run(owner, effect, attempt, receipt ?? null, receipt ?? null)
      } finally {
        db.close()
      }
    },
  }
}

/** The paid-effect gate reserves before its ledger write. Once the provider takes ownership, only
 * its dispatcher drain releases that permit, even if the effect cancels first. */
export function contextTransportQuota(dir: string) {
  type Provider = import('@agnes/core').Provider
  const reservations = new Map<string, () => void>()
  const refusals = new Map<string, () => Promise<void> | void>()
  const sideCallQuota = Object.assign(
    async (attempt: { attemptId: string; effectId?: string; notSent?: () => Promise<void> | void }) => {
      if (reservations.has(attempt.attemptId)) throw new Error('duplicate physical attempt')
      const release = acquireContextTransport(
        dir,
        attempt.effectId && !attempt.effectId.startsWith('side:') ? 'foreground' : 'background',
      )
      reservations.set(attempt.attemptId, release)
      if (attempt.notSent) refusals.set(attempt.attemptId, attempt.notSent)
      return () => {
        if (reservations.get(attempt.attemptId) === release) {
          reservations.delete(attempt.attemptId)
          refusals.delete(attempt.attemptId)
          release()
        }
      }
    },
    {
      ...receiptStore(dir),
      hasBackgroundSlot() {
        const db = configuration(dir)
        try {
          return Number(db.prepare('SELECT total FROM quota WHERE id=1').get()?.total) > 1
        } finally {
          db.close()
        }
      },
    },
  )
  return {
    sideCallQuota,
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
            const onClose = new Set<() => void>()
            let busy: unknown
            const proofWrites: Promise<void>[] = []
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
                  const isCancelled = () =>
                    closed || ended || options.signal.aborted || Boolean(transport?.signal?.aborted)
                  try {
                    const check = await options.beforePhysicalSend!(attempt, transport)
                    if (isCancelled()) throw new Error('physical transport cancelled')
                    const reserved = reservations.get(attempt.attemptId)
                    const release =
                      reserved ??
                      (await acquireForegroundTransport(dir, {
                        isCancelled,
                        drained,
                        signals: [options.signal, transport?.signal],
                        onClose,
                      }))
                    if (!reserved && isCancelled()) {
                      release()
                      throw new Error('physical transport cancelled')
                    }
                    const notSent = refusals.get(attempt.attemptId)
                    refusals.delete(attempt.attemptId)
                    reservations.delete(attempt.attemptId)
                    inFlight.add(release)
                    void drained.then(
                      () => {
                        release()
                        inFlight.delete(release)
                      },
                      () => undefined,
                    )
                    let authorized = false
                    return () => {
                      try {
                        if (isCancelled()) throw new Error('physical transport cancelled')
                        check?.()
                        transport?.signal?.throwIfAborted()
                        authorized = true
                      } catch (error) {
                        if (!authorized && notSent) proofWrites.push(Promise.resolve(notSent()))
                        throw error
                      }
                    }
                  } catch (error) {
                    await refusals.get(attempt.attemptId)?.()
                    if (isSkippedBusy(error)) busy = error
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
              for (const notify of onClose) notify()
              onClose.clear()
              await Promise.all(proofWrites)
            }
          }
        },
      })
    },
  }
}
