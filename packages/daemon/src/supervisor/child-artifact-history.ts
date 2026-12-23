import type { ScanRead } from '@agnes/host'
import { type EventEnvelope, sessionArtifactRoots } from '@agnes/protocol'
import { artifactHistoryReader, artifactHistoryStamp } from './session-reads.js'
import type { MediaWorker } from './worker-media-permits.js'

type FactRead = (sessionKey: string) => ScanRead<EventEnvelope>
type RasterMime = 'image/png' | 'image/jpeg'
type Registrations = Readonly<Record<string, number | undefined>>
type Scope = Readonly<{
  read: FactRead
  ownership: object
  worker: MediaWorker
  generation: number
  channel: object
  rootKey: string
  childKey: string
  lane: string
  ownerStamp: symbol
}>

type Summary = Readonly<{
  scope: Scope
  stamp: symbol
  expiresAt: number
  registrations: Registrations
}>

type ReplayProof = { registrations: Registrations | undefined }
type RegistrationResult = Readonly<{ size: number; proof: ReplayProof | undefined }>
type Subscriber = {
  key: string
  finish(size?: number, proof?: ReplayProof): void
}

type Replay = {
  scope: Scope
  stamp: symbol
  stop: AbortController
  subscribers: Set<Subscriber>
}

export type ChildHistoryRead = Readonly<{
  isCurrent(): boolean
  registrationSize(
    scan: ScanRead<EventEnvelope>,
    sha256: string,
    mime: RasterMime,
    signal: AbortSignal,
  ): Promise<number | undefined>
  publish(): void
}>

const RETAIN_MS = 5_000
const MAX_REGISTRATIONS = 2_048
const MAX_REGISTRATION_BYTES = 128 * 1024
const MAX_SHARED_REPLAYS = 4
const MAX_REPLAY_SUBSCRIBERS = 32

function* rasterRegistrations(history: readonly unknown[]) {
  for (const value of history) {
    const row = value as EventEnvelope
    if (row.type !== 'x/core/artifact.registered') continue
    for (const ref of sessionArtifactRoots(row) ?? []) {
      if (ref.size === undefined || (ref.mime !== 'image/png' && ref.mime !== 'image/jpeg')) continue
      yield [`${ref.mime}:${ref.sha256}`, ref.size] as const
    }
  }
}

export async function childArtifactRegistrationSize(
  scan: ScanRead<EventEnvelope>,
  childKey: string,
  lane: string,
  sha256: string,
  mime: RasterMime,
  signal: AbortSignal,
) {
  const history = await artifactHistoryReader(() => scan).read(childKey, lane, signal)
  const wanted = `${mime}:${sha256}`
  for (const [key, size] of rasterRegistrations(history)) {
    if (key === wanted) return size
  }
  return undefined
}

function sameScope(a: Scope, b: Scope) {
  return (
    a.read === b.read &&
    a.ownership === b.ownership &&
    a.worker === b.worker &&
    a.generation === b.generation &&
    a.channel === b.channel &&
    a.rootKey === b.rootKey &&
    a.childKey === b.childKey &&
    a.lane === b.lane &&
    a.ownerStamp === b.ownerStamp
  )
}

/** Each handler shares active registration replays and retains at most one complete summary. */
export class ChildArtifactHistory {
  private readonly replays = new Set<Replay>()
  private readonly shutdown = new AbortController()
  private summary: Summary | undefined
  private expiry: ReturnType<typeof setTimeout> | undefined
  private latest: WeakRef<ReplayProof> | undefined

  private discardProof() {
    const proof = this.latest?.deref()
    if (proof) proof.registrations = undefined
    this.latest = undefined
  }

  private subscribe(replay: Replay, key: string, signal: AbortSignal) {
    return new Promise<RegistrationResult | undefined>((resolve) => {
      const subscriber: Subscriber = {
        key,
        finish(size, proof) {
          signal.removeEventListener('abort', cancel)
          replay.subscribers.delete(subscriber)
          resolve(size === undefined ? undefined : { size, proof })
        },
      }
      const cancel = () => {
        subscriber.finish()
        if (replay.subscribers.size === 0) {
          this.replays.delete(replay)
          replay.stop.abort()
        }
      }
      replay.subscribers.add(subscriber)
      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  private async replay(scan: ScanRead<EventEnvelope>, replay: Replay, proof?: ReplayProof) {
    const { scope, stamp, stop, subscribers } = replay
    const { read, childKey, lane } = scope
    try {
      const history = await artifactHistoryReader(() => scan).read(childKey, lane, stop.signal)
      if (stop.signal.aborted || artifactHistoryStamp(read, childKey) !== stamp) return

      const sizes = new Map<string, number | undefined>()
      for (const { key } of subscribers) sizes.set(key, undefined)
      let registrations: Record<string, number> | undefined =
        proof && this.latest?.deref() === proof ? Object.create(null) : undefined
      let count = 0
      let bytes = 2 // Object braces in the compact registration representation.
      for (const [key, size] of rasterRegistrations(history)) {
        if (sizes.has(key)) sizes.set(key, size)
        if (!registrations) continue
        bytes += Buffer.byteLength(key) + String(size).length + 4
        if (++count > MAX_REGISTRATIONS || bytes > MAX_REGISTRATION_BYTES) registrations = undefined
        else registrations[key] = size
      }
      if (proof && registrations) proof.registrations = Object.freeze(registrations)
      for (const subscriber of subscribers) subscriber.finish(sizes.get(subscriber.key), proof)
    } catch {
      // A failed or conflicting replay cannot authorize any subscriber.
    } finally {
      this.replays.delete(replay)
      for (const subscriber of subscribers) subscriber.finish()
    }
  }

  private requestReplay(
    scan: ScanRead<EventEnvelope>,
    scope: Scope,
    stamp: symbol,
    key: string,
    signal: AbortSignal,
  ) {
    const active = [...this.replays].find(
      (replay) => replay.stamp === stamp && sameScope(replay.scope, scope),
    )
    if (active && active.subscribers.size < MAX_REPLAY_SUBSCRIBERS) return this.subscribe(active, key, signal)

    const replay = { scope, stamp, stop: new AbortController(), subscribers: new Set<Subscriber>() }
    const result = this.subscribe(replay, key, signal)
    // At capacity, keep the original per-request behavior without retaining another replay.
    let proof: ReplayProof | undefined
    if (!active && this.replays.size < MAX_SHARED_REPLAYS) {
      this.replays.add(replay)
      this.discardProof()
      proof = { registrations: undefined }
      // Delivery holds the candidate only while a caller is validating a result.
      this.latest = new WeakRef(proof)
    }
    void this.replay(scan, replay, proof)
    return result
  }

  begin(scope: Scope): ChildHistoryRead | undefined {
    if (this.shutdown.signal.aborted) return undefined
    const { read, childKey, worker } = scope
    const stamp = artifactHistoryStamp(read, childKey)
    if (stamp === undefined) return undefined
    let completed: ReplayProof | undefined
    return {
      isCurrent: () => !this.shutdown.signal.aborted && artifactHistoryStamp(read, childKey) === stamp,
      registrationSize: async (scan, sha256, mime, requestSignal) => {
        const signal = AbortSignal.any([this.shutdown.signal, worker.exited, requestSignal])
        if (signal.aborted) return undefined
        const key = `${mime}:${sha256}`
        const saved = this.summary
        if (saved?.stamp === stamp && saved.expiresAt > performance.now() && sameScope(saved.scope, scope))
          return saved.registrations[key]

        const registration = await this.requestReplay(scan, scope, stamp, key, signal)
        completed = registration?.proof
        return registration?.size
      },
      // The caller rechecks the sampled cut and authorizes delivery before publication.
      publish: () => {
        const registrations = completed?.registrations
        if (!registrations || this.latest?.deref() !== completed) return
        this.discardProof()
        this.summary = Object.freeze({
          scope: Object.freeze(scope),
          stamp,
          expiresAt: performance.now() + RETAIN_MS,
          registrations,
        })
        clearTimeout(this.expiry)
        this.expiry = setTimeout(() => {
          this.summary = undefined
          this.expiry = undefined
        }, RETAIN_MS)
        this.expiry.unref()
      },
    }
  }

  dispose() {
    this.shutdown.abort()
    this.discardProof()
    this.summary = undefined
    clearTimeout(this.expiry)
    this.expiry = undefined
  }
}
