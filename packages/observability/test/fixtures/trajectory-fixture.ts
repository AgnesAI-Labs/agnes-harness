import { createHash } from 'node:crypto'
import { mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { jcs, type ObserverReceipt } from '@agnes/protocol'
import { syncDirectory } from '@agnes/system-node'
import { decodeIngestManifest, type IngestManifest } from '../../src/ingest-contract.js'

type Manifest = Extract<IngestManifest, { channel: 'trajectory' }>
type Ack = Extract<ObserverReceipt, { channel: 'trajectory' }>
type Line =
  | { version: 1; kind: 'event'; seq: number; sourceIntegrity: string; event: { seq: number } }
  | { version: 1; kind: 'omission'; seq: number; reason: 'history' | 'control' | 'feedback' }
type Journal =
  | { kind: 'frame'; batch: string; index: number; bytes: string }
  | { kind: 'accept'; batch: string; ack: Ack; events: [string, string][]; seqs: [string, string][] }
const FRAME_BYTES = 256 * 1024
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const invalid = (): never => {
  throw new Error('invalidTrajectoryRequest')
}

/** Synthetic local conformance receiver for channel 3. It is never production receiver authority. */
export async function openTrajectoryReceiverFixture(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = await open(join(directory, 'trajectory.jsonl'), 'a+', 0o600)
  const frames = new Map<string, Map<number, Uint8Array>>()
  const accepted = new Map<string, Ack>()
  // (destination, stream, seq, sourceIntegrity, rules) -> envelope digest, and (destination, stream, seq) -> integrity.
  const events = new Map<string, string>(),
    seqs = new Map<string, string>()
  const apply = (entry: Journal) => {
    if (entry.kind === 'frame') {
      const batch = frames.get(entry.batch) ?? new Map<number, Uint8Array>()
      batch.set(entry.index, Buffer.from(entry.bytes, 'base64'))
      frames.set(entry.batch, batch)
      return
    }
    accepted.set(entry.batch, entry.ack)
    for (const [key, value] of entry.events) events.set(key, value)
    for (const [key, value] of entry.seqs) seqs.set(key, value)
    frames.delete(entry.batch)
  }
  for (const line of (await file.readFile('utf8')).split('\n')) if (line) apply(JSON.parse(line) as Journal)
  let queue = Promise.resolve()
  const append = async (entry: Journal) => {
    await file.appendFile(`${JSON.stringify(entry)}\n`)
    await file.sync()
    await syncDirectory(directory)
    apply(entry)
  }
  const accept = async (manifest: Manifest, key: string, parts: Map<number, Uint8Array>) => {
    const payload = Buffer.concat([...Array(manifest.frameCount).keys()].map((index) => parts.get(index)!))
    if (sha256(payload) !== manifest.payloadDigest) invalid()
    const lines = payload.toString('utf8').split('\n')
    if (lines.pop() !== '') invalid()
    const added: [string, string][] = [],
      bound: [string, string][] = []
    let expected = manifest.fromSeq
    for (const text of lines) {
      // A complete line is at most the 4 MiB inner event plus its fixed wrapper; JCS must round-trip.
      if (Buffer.byteLength(text) > 4 * 1024 * 1024 + 146) invalid()
      const line = JSON.parse(text) as Line
      if (jcs(line) !== text || line.version !== 1 || line.seq !== expected) invalid()
      if (line.kind === 'event') {
        if (line.event?.seq !== line.seq || !/^[0-9a-f]{64}$/.test(line.sourceIntegrity)) invalid()
        const seqKey = jcs([manifest.destinationId, manifest.streamId, line.seq]),
          eventKey = jcs([seqKey, line.sourceIntegrity, manifest.rulesDigest]),
          digest = sha256(text)
        if ((seqs.get(seqKey) ?? line.sourceIntegrity) !== line.sourceIntegrity) return 409
        if ((events.get(eventKey) ?? digest) !== digest) return 409
        added.push([eventKey, digest])
        bound.push([seqKey, line.sourceIntegrity])
      } else if (!['history', 'control', 'feedback'].includes(line.reason) || Object.keys(line).length !== 4)
        invalid()
      expected++
    }
    if (expected !== manifest.toSeq + 1) invalid()
    const ack: Ack = {
      version: manifest.version,
      channel: 'trajectory',
      destinationId: manifest.destinationId,
      streamId: manifest.streamId,
      epoch: manifest.epoch,
      batchId: manifest.batchId,
      payloadDigest: manifest.payloadDigest,
      durable: true,
      acceptedThrough: manifest.toSeq,
    }
    await append({ kind: 'accept', batch: key, ack, events: added, seqs: bound })
    return ack
  }
  return {
    /** Durable before any 200: a lost response still leaves the batch accepted for its retry. */
    receive(
      header: string,
      body: Uint8Array,
    ): Promise<{ status: number; body: unknown; manifest: Manifest }> {
      const work = queue.then(async () => {
        const manifest = decodeIngestManifest(header)
        if (manifest.channel !== 'trajectory' || body.byteLength > FRAME_BYTES || !body.byteLength) invalid()
        const checked = manifest as Manifest
        if (sha256(body) !== checked.frameDigest) invalid()
        const key = jcs([checked.destinationId, checked.streamId, checked.epoch, checked.batchId])
        const done = accepted.get(key)
        if (done) return { status: 200, body: done, manifest: checked }
        const stored = frames.get(key)?.get(checked.frameIndex)
        if (stored && sha256(stored) !== checked.frameDigest)
          return { status: 409, body: { error: 'identityConflict' }, manifest: checked }
        if (!stored)
          await append({
            kind: 'frame',
            batch: key,
            index: checked.frameIndex,
            bytes: Buffer.from(body).toString('base64'),
          })
        const parts = frames.get(key)!
        if (parts.size < checked.frameCount || checked.frameIndex !== checked.frameCount - 1)
          return { status: 202, body: { stored: true }, manifest: checked }
        const result = await accept(checked, key, parts)
        if (result === 409) return { status: 409, body: { error: 'identityConflict' }, manifest: checked }
        return { status: 200, body: result, manifest: checked }
      })
      queue = work.then(
        () => undefined,
        () => undefined,
      )
      return work
    },
    accepted: () => [...accepted.values()],
    close: () => file.close(),
  }
}
