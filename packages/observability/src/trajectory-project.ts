import { createHash } from 'node:crypto'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { isPrivateControlEvent, jcsChunks } from '@agnes/protocol'
import { filterObserverEvent, requireObserverPrivacy } from './observer-privacy.js'
import type {
  TrajectoryEnvelope,
  TrajectoryFrame,
  TrajectoryProjectionInput,
  TrajectorySourceRow,
} from './trajectory-delivery-contract.js'

const EVENT_BYTES = 4 * 1024 * 1024
const BATCH_BYTES = 8 * 1024 * 1024
const FRAME_BYTES = 256 * 1024
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const sequence = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
function fail(reason: string): never {
  throw Error(reason)
}

/** Validate JSON structure before the shared recursive filter and own its detached result. */
function inspect(value: unknown, freeze = false): void {
  let nodes = 0
  const active = new Set<object>()
  const walk = (item: unknown, depth: number): void => {
    if (++nodes > 65536 || depth > 64) fail('trajectoryEventTooLarge')
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return
    if (typeof item === 'number' && Number.isFinite(item)) return
    if (!item || typeof item !== 'object' || active.has(item)) fail('trajectoryEventInvalid')
    const array = Array.isArray(item),
      prototype = Object.getPrototypeOf(item)
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
      fail('trajectoryEventInvalid')
    active.add(item)
    let count = 0
    for (const key of Reflect.ownKeys(item)) {
      if (array && key === 'length') continue
      const property = Object.getOwnPropertyDescriptor(item, key)
      if (typeof key !== 'string' || !property?.enumerable || !Object.hasOwn(property, 'value'))
        fail('trajectoryEventInvalid')
      if (array && key !== String(count)) fail('trajectoryEventInvalid')
      count++
      walk(property.value, depth + 1)
    }
    if (array && count !== item.length) fail('trajectoryEventInvalid')
    active.delete(item)
    if (freeze) Object.freeze(item)
  }
  walk(value, 0)
}

function projectionContext(input: TrajectoryProjectionInput) {
  const { signal } = input
  signal.throwIfAborted()
  const { fromSeq, acceptedThrough } = input.range
  const target = input.range.target && Object.freeze({ ...input.range.target })
  if (target === null) return
  if (
    !target ||
    !sequence(fromSeq) ||
    fromSeq < 1 ||
    !sequence(target.seq) ||
    target.seq < fromSeq ||
    !sequence(target.fixedSourceCut) ||
    target.seq > target.fixedSourceCut ||
    !sequence(target.ownerGeneration) ||
    target.ownerGeneration < 1 ||
    ![
      target.integrityDigest,
      target.fixedSourceDigest,
      target.grantDigest,
      target.rulesDigest,
      target.policyContextDigest,
    ].every(digest) ||
    (acceptedThrough !== undefined && (!sequence(acceptedThrough) || acceptedThrough + 1 !== fromSeq))
  )
    fail('trajectorySourceTargetInvalid')
  if (target.fixedSourceCut === target.seq && target.fixedSourceDigest !== target.integrityDigest)
    fail('trajectorySourceTargetInvalid')
  const original = input.policy
  if (
    original?.implementation !== 'observer-mandatory-v1' ||
    !digest(original.rulesDigest) ||
    !digest(original.contextDigest) ||
    original.rulesDigest !== target.rulesDigest ||
    original.contextDigest !== target.policyContextDigest ||
    typeof original.tainted !== 'boolean' ||
    !Array.isArray(original.secrets) ||
    original.secrets.some((secret) => typeof secret !== 'string')
  )
    fail('trajectoryProjectionRulesUnavailable')
  const privacy = requireObserverPrivacy(original.privacy)
  const policy = Object.freeze({
    privacy: Object.freeze({ ...privacy, privateRoots: Object.freeze([...privacy.privateRoots]) }),
    tainted: original.tainted,
    secrets: Object.freeze([...original.secrets]),
  })
  let lastYield = performance.now()
  const checkpoint = (): Promise<void> | undefined => {
    signal.throwIfAborted()
    if (performance.now() - lastYield < 5) return
    return yieldTurn(undefined, { signal }).then(() => {
      signal.throwIfAborted()
      lastYield = performance.now()
    })
  }
  const count = async (value: unknown, max: number): Promise<number> => {
    let bytes = 0
    for (const token of jcsChunks(value)) {
      bytes += Buffer.byteLength(token, 'utf8')
      if (bytes > max) fail('trajectoryEventTooLarge')
      const pause = checkpoint()
      if (pause) await pause
    }
    return bytes
  }
  const envelope = async (
    row: TrajectorySourceRow,
  ): Promise<{ value: TrajectoryEnvelope; bytes: number }> => {
    const seq = row.event.seq
    if (
      !['eligible', 'history'].includes(row.eligibility) ||
      (row.exclusion !== null && !['control', 'feedback'].includes(row.exclusion)) ||
      (row.integrityDigest !== null && !digest(row.integrityDigest))
    )
      fail('trajectorySourceRowInvalid')
    let value: TrajectoryEnvelope
    if (row.eligibility === 'history')
      value = Object.freeze({ version: 1, kind: 'omission', seq, reason: 'history' })
    else if (row.exclusion !== null) {
      if (!isPrivateControlEvent(row.event)) fail('trajectorySourceRowInvalid')
      value = Object.freeze({ version: 1, kind: 'omission', seq, reason: row.exclusion })
    } else {
      if (!digest(row.integrityDigest)) fail('trajectorySourceProofUnavailable')
      inspect(row.event)
      const filtered = filterObserverEvent(row.event, policy.privacy, policy.tainted, policy.secrets)
      if (!filtered || filtered.event.seq !== seq) fail('trajectoryEventUnavailable')
      inspect(filtered.event, true)
      await count(row.event, EVENT_BYTES)
      await count(filtered.event, EVENT_BYTES)
      value = Object.freeze({
        version: 1,
        kind: 'event',
        seq,
        sourceIntegrity: row.integrityDigest,
        event: filtered.event,
      })
    }
    return { value, bytes: (await count(value, EVENT_BYTES + 145)) + 1 }
  }

  return { signal, fromSeq, acceptedThrough, target, checkpoint, envelope }
}

/** One immutable source span, one filtered event and one filling frame; no delivery authority. */
export async function* projectTrajectory(input: TrajectoryProjectionInput): AsyncGenerator<TrajectoryFrame> {
  const context = projectionContext(input)
  if (!context) return
  const { signal, fromSeq, acceptedThrough, target, checkpoint, envelope } = context
  const encoder = new TextEncoder(),
    scalar = new Uint8Array(4)
  let batchIndex = 0,
    index = 0,
    frame = new Uint8Array(FRAME_BYTES),
    used = 0
  let batchFrom = fromSeq,
    sourceCount = 0,
    payloadBytes = 0
  let toSeq = fromSeq - 1,
    sourceDigest: string | null = null
  let payloadHash = createHash('sha256')
  const output = (complete?: TrajectoryFrame['complete']): TrajectoryFrame => {
    signal.throwIfAborted()
    const bytes = frame.subarray(0, used)
    if (!bytes.length) fail('trajectoryFrameEmpty')
    return Object.freeze({
      batchIndex,
      index,
      bytes,
      digest: createHash('sha256').update(bytes).digest('hex'),
      ...(complete ? { complete } : {}),
    })
  }
  const finish = (): TrajectoryFrame => {
    if (!digest(sourceDigest)) fail('trajectorySourceProofUnavailable')
    return output(
      Object.freeze({
        fromSeq: batchFrom,
        toSeq,
        sourceDigest,
        sourceCount,
        payloadBytes,
        payloadDigest: payloadHash.digest('hex'),
        frameCount: index + 1,
      }),
    )
  }
  function* tokens(value: TrajectoryEnvelope) {
    yield* jcsChunks(value)
    yield '\n'
  }
  async function* emit(value: TrajectoryEnvelope): AsyncGenerator<TrajectoryFrame> {
    for (const token of tokens(value)) {
      let at = 0
      while (at < token.length) {
        const pause = checkpoint()
        if (pause) await pause
        if (used === FRAME_BYTES) {
          yield output()
          frame = new Uint8Array(FRAME_BYTES)
          used = 0
          index++
          signal.throwIfAborted()
        }
        const encoded = encoder.encodeInto(token.slice(at), frame.subarray(used))
        if (encoded.read) {
          payloadHash.update(frame.subarray(used, used + encoded.written))
          used += encoded.written
          at += encoded.read
        } else {
          // A scalar may straddle the raw byte boundary; encode it once into <=4 bytes.
          const code = token.codePointAt(at)
          if (code === undefined) fail('trajectoryEventInvalid')
          const character = String.fromCodePoint(code)
          const size = encoder.encodeInto(character, scalar).written
          for (let offset = 0; offset < size; ) {
            if (used === FRAME_BYTES) {
              yield output()
              frame = new Uint8Array(FRAME_BYTES)
              used = 0
              index++
              signal.throwIfAborted()
            }
            const length = Math.min(size - offset, FRAME_BYTES - used)
            frame.set(scalar.subarray(offset, offset + length), used)
            payloadHash.update(frame.subarray(used, used + length))
            used += length
            offset += length
          }
          at += character.length
        }
      }
    }
  }
  let expected = fromSeq
  for await (const source of input.rows) {
    signal.throwIfAborted()
    if (!source?.event || source.event.seq !== expected) fail('trajectorySourceOrderInvalid')
    const row = Object.freeze({ ...source })
    if (
      expected === fromSeq &&
      acceptedThrough === undefined &&
      (row.eligibility !== 'eligible' || row.exclusion !== null)
    )
      fail('trajectorySourceFirstExecutionRequired')
    if (
      expected === target.seq &&
      (row.eligibility !== 'eligible' ||
        row.exclusion !== null ||
        row.integrityDigest !== target.integrityDigest)
    )
      fail('trajectorySourceTargetInvalid')
    const next = await envelope(row)
    if (sourceCount && (sourceCount === 64 || payloadBytes + next.bytes > BATCH_BYTES)) {
      yield finish()
      batchIndex++
      index = 0
      frame = new Uint8Array(FRAME_BYTES)
      used = 0
      batchFrom = expected
      sourceCount = 0
      payloadBytes = 0
      payloadHash = createHash('sha256')
    }
    yield* emit(next.value)
    sourceCount++
    payloadBytes += next.bytes
    toSeq = expected
    sourceDigest = row.integrityDigest
    if (expected === target.seq) {
      yield finish()
      return
    }
    expected++
  }
  fail('trajectorySourceTargetMissing')
}
