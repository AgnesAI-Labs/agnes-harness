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

async function replayRegistrations(
  scan: ScanRead<EventEnvelope>,
  childKey: string,
  lane: string,
  sha256: string,
  mime: RasterMime,
  signal: AbortSignal,
  retain?: () => boolean,
) {
  const history = await artifactHistoryReader(() => scan).read(childKey, lane, signal)
  let summary: Record<string, number> | undefined = retain?.() ? Object.create(null) : undefined
  let count = 0
  let bytes = 2 // Object braces in the compact registration representation.
  let size: number | undefined
  for (const value of history) {
    const row = value as EventEnvelope
    if (row.type !== 'x/core/artifact.registered') continue
    for (const ref of sessionArtifactRoots(row) ?? []) {
      if (ref.size === undefined || (ref.mime !== 'image/png' && ref.mime !== 'image/jpeg')) continue
      if (ref.sha256 === sha256 && ref.mime === mime) size = ref.size
      if (!summary) continue
      const key = `${ref.mime}:${ref.sha256}`
      bytes += Buffer.byteLength(key) + String(ref.size).length + 4
      if (++count > MAX_REGISTRATIONS || bytes > MAX_REGISTRATION_BYTES) summary = undefined
      else summary[key] = ref.size
    }
  }
  return { size, registrations: summary && Object.freeze(summary) }
}

export async function childArtifactRegistrationSize(
  scan: ScanRead<EventEnvelope>,
  childKey: string,
  lane: string,
  sha256: string,
  mime: RasterMime,
  signal: AbortSignal,
) {
  return (await replayRegistrations(scan, childKey, lane, sha256, mime, signal)).size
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

/** A worker-request handler retains only the last successful, complete registration replay. */
export class ChildArtifactHistory {
  private summary: Summary | undefined
  private expiry: ReturnType<typeof setTimeout> | undefined
  private latest: symbol | undefined
  private disposed = false

  begin(scope: Scope): ChildHistoryRead | undefined {
    if (this.disposed) return undefined
    const { read, childKey, lane } = scope
    const stamp = artifactHistoryStamp(read, childKey)
    if (stamp === undefined) return undefined
    const attempt = Symbol()
    this.latest = attempt
    let completed: Registrations | undefined
    return {
      isCurrent: () => !this.disposed && artifactHistoryStamp(read, childKey) === stamp,
      registrationSize: async (scan, sha256, mime, signal) => {
        const saved = this.summary
        if (saved?.stamp === stamp && saved.expiresAt > performance.now() && sameScope(saved.scope, scope))
          return saved.registrations[`${mime}:${sha256}`]
        const replay = await replayRegistrations(
          scan,
          childKey,
          lane,
          sha256,
          mime,
          signal,
          () => !signal.aborted && this.latest === attempt,
        )
        completed = replay.registrations
        return replay.size
      },
      // The caller rechecks the sampled cut and authorizes delivery before publication.
      publish: () => {
        if (!completed || this.latest !== attempt) return
        this.summary = Object.freeze({
          scope: Object.freeze(scope),
          stamp,
          expiresAt: performance.now() + RETAIN_MS,
          registrations: completed,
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
    this.disposed = true
    this.latest = undefined
    this.summary = undefined
    clearTimeout(this.expiry)
    this.expiry = undefined
  }
}
