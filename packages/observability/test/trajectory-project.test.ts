import { createHash } from 'node:crypto'
import { type EventEnvelope, jcs } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import type {
  TrajectoryFrame,
  TrajectoryPolicyImplementation,
  TrajectoryProjectionInput,
  TrajectorySourceRow,
} from '../src/trajectory-delivery-contract.js'
import { projectTrajectory } from '../src/trajectory-project.js'

const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const proof = (seq: number) => seq.toString(16).padStart(64, '0')
const policy = (): TrajectoryPolicyImplementation => ({
  implementation: 'observer-mandatory-v1',
  rulesDigest: 'a'.repeat(64),
  contextDigest: 'b'.repeat(64),
  privacy: { privateRoots: ['/synthetic/private'], workspace: '/synthetic/work', memory: false },
  tainted: false,
  secrets: ['fixture-credential-value'],
})
const event = (seq: number, data: object = { text: 'hello' }, type = 'message/part'): EventEnvelope =>
  ({ seq, type, data, lane: 'main', origin: 'system', trust: 'trusted' }) as EventEnvelope
const row = (seq: number, data?: object): TrajectorySourceRow => ({
  event: event(seq, data),
  integrityDigest: proof(seq),
  eligibility: 'eligible',
  exclusion: null,
})
async function* rows(values: readonly TrajectorySourceRow[]) {
  yield* values
}
function input(values: readonly TrajectorySourceRow[], acceptedThrough?: number): TrajectoryProjectionInput {
  const first = values[0],
    last = values.at(-1)
  if (!first || !last?.integrityDigest) throw Error('invalid fixture')
  return {
    range: {
      fromSeq: first.event.seq,
      ...(acceptedThrough === undefined ? {} : { acceptedThrough }),
      target: {
        seq: last.event.seq,
        integrityDigest: last.integrityDigest,
        fixedSourceCut: last.event.seq + 3,
        fixedSourceDigest: 'c'.repeat(64),
        grantDigest: 'd'.repeat(64),
        rulesDigest: 'a'.repeat(64),
        policyContextDigest: 'b'.repeat(64),
        ownerGeneration: 1,
      },
    },
    rows: rows(values),
    policy: policy(),
    signal: new AbortController().signal,
  }
}
async function collect(value: TrajectoryProjectionInput) {
  const frames: TrajectoryFrame[] = []
  for await (const frame of projectTrajectory(value)) frames.push(frame)
  return frames
}
const body = (frames: readonly TrajectoryFrame[]) => Buffer.concat(frames.map((frame) => frame.bytes))
const envelopes = (frames: readonly TrajectoryFrame[]) =>
  body(frames)
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line))
const expectedLine = (source: TrajectorySourceRow) =>
  `${jcs({
    version: 1,
    kind: 'event',
    seq: source.event.seq,
    sourceIntegrity: source.integrityDigest,
    event: source.event,
  })}\n`

describe('trajectory projection', () => {
  it('streams complete multibyte events across raw frame boundaries with exact JCS/LF and source proof', async () => {
    const source = row(1, { text: '🙂界'.repeat(60_000) })
    const frames = await collect(input([source]))
    const expected = Buffer.from(expectedLine(source))
    expect(body(frames)).toEqual(expected)
    expect(frames.length).toBe(2)
    for (const [index, frame] of frames.entries()) {
      expect(frame.batchIndex).toBe(0)
      expect(frame.index).toBe(index)
      expect(Buffer.from(frame.bytes).equals(expected.subarray(index * 262144, (index + 1) * 262144))).toBe(
        true,
      )
      expect(frame.digest).toBe(digest(frame.bytes))
      expect(frame.bytes.length).toBeGreaterThan(0)
      expect(frame.bytes.length).toBeLessThanOrEqual(262144)
      if (index === 0) expect(frame).not.toHaveProperty('complete')
    }
    expect(frames.at(-1)?.complete).toEqual({
      fromSeq: 1,
      toSeq: 1,
      sourceDigest: proof(1),
      sourceCount: 1,
      payloadBytes: expected.length,
      payloadDigest: digest(expected),
      frameCount: 2,
    })
    expect(envelopes(frames)[0].event.data.text).toHaveLength(180_000)
    expect(envelopes(frames)[0].sourceIntegrity).not.toBe(digest(jcs(source.event)))
  })

  it('holds an exactly full final frame for completion without an empty terminal frame', async () => {
    const base = row(1, { text: '' })
    const source = row(1, { text: 'x'.repeat(262144 - Buffer.byteLength(expectedLine(base))) })
    const frames = await collect(input([source]))
    expect(frames).toHaveLength(1)
    expect(frames[0]?.bytes.length).toBe(262144)
    expect(frames[0]?.complete?.frameCount).toBe(1)
    expect(body(frames)).toEqual(Buffer.from(expectedLine(source)))
  })

  it('uses the actual shared mandatory secret and structural memory filter without preview truncation', async () => {
    const value = input([
      row(1, {
        text: 'safe '.repeat(2000),
        authorization: 'fixture-credential-value',
        nested: 'fixture-credential-value',
      }),
    ])
    const filtered = envelopes(await collect(value))[0].event
    expect(filtered.data).toEqual({
      text: 'safe '.repeat(2000),
      authorization: '<redacted>',
      nested: '<redacted>',
    })
    const memory = {
      ...value,
      rows: rows([row(1, { text: 'private memory', turn: 2, tokens: { input: 3 } })]),
      policy: { ...policy(), privacy: { ...policy().privacy, memory: true } },
    }
    expect(envelopes(await collect(memory))[0].event.data).toEqual({
      memoryContentOmitted: true,
      turn: 2,
      tokens: { input: 3 },
    })
    const privatePath = input([row(1, { text: '/synthetic/private/a', turn: 3 })])
    expect(envelopes(await collect(privatePath))[0].event.data).toEqual({
      memoryContentOmitted: true,
      turn: 3,
    })
  })

  it('emits exact omission keys, history precedence, and preserves available mixed-page proof', async () => {
    const values: TrajectorySourceRow[] = [
      {
        ...row(101),
        event: event(101, { original: 'hidden' }, 'x/observer/prepared'),
        eligibility: 'history',
        exclusion: 'control',
        integrityDigest: null,
      },
      { ...row(102), event: event(102, { hidden: true }, 'x/observer/receipt'), exclusion: 'control' },
      { ...row(103), event: event(103, { hidden: true }, 'x/feedback/rating'), exclusion: 'feedback' },
      row(104),
    ]
    const frames = await collect(input(values, 100))
    expect(envelopes(frames).slice(0, 3)).toEqual([
      { version: 1, kind: 'omission', seq: 101, reason: 'history' },
      { version: 1, kind: 'omission', seq: 102, reason: 'control' },
      { version: 1, kind: 'omission', seq: 103, reason: 'feedback' },
    ])
    expect(frames.at(-1)?.complete?.sourceDigest).toBe(proof(104))
    expect(envelopes(frames)[3].sourceIntegrity).toBe(proof(104))
  })

  it('counts all 64 rows and allows omission-only batches anchored by a fixed later execution target', async () => {
    const values = Array.from(
      { length: 130 },
      (_, i): TrajectorySourceRow => (i === 129 ? row(i + 101) : { ...row(i + 101), eligibility: 'history' }),
    )
    const frames = await collect(input(values, 100))
    expect(frames.map((frame) => frame.complete)).toEqual([
      expect.objectContaining({ fromSeq: 101, toSeq: 164, sourceCount: 64, sourceDigest: proof(164) }),
      expect.objectContaining({ fromSeq: 165, toSeq: 228, sourceCount: 64, sourceDigest: proof(228) }),
      expect.objectContaining({ fromSeq: 229, toSeq: 230, sourceCount: 2, sourceDigest: proof(230) }),
    ])
    expect(frames.map((frame) => [frame.batchIndex, frame.index])).toEqual([
      [0, 0],
      [1, 0],
      [2, 0],
    ])
    expect(
      envelopes(frames)
        .slice(0, 129)
        .every((value) => value.kind === 'omission'),
    ).toBe(true)
  })

  it('does not read or emit controls when the owner has no selected execution target', async () => {
    const value = input([row(1)])
    value.range = { ...value.range, target: null }
    value.rows = {
      [Symbol.asyncIterator]() {
        throw Error('must not acquire source')
      },
    }
    expect(await collect(value)).toEqual([])
  })

  it('stops at the fixed execution target without reading later observer preparation rows', async () => {
    const value = input([row(1)])
    value.rows = (async function* () {
      yield row(1)
      throw Error('read past target')
    })()
    expect((await collect(value)).at(-1)?.complete?.toSeq).toBe(1)
  })

  it.each([
    [
      'missing eligible proof',
      (value: TrajectoryProjectionInput) => {
        value.rows = rows([{ ...row(1), integrityDigest: null }])
      },
    ],
    [
      'malformed proof',
      (value: TrajectoryProjectionInput) => {
        value.rows = rows([{ ...row(1), integrityDigest: 'not-a-digest' }])
      },
    ],
    [
      'target digest mismatch',
      (value: TrajectoryProjectionInput) => {
        value.rows = rows([{ ...row(1), integrityDigest: proof(2) }])
      },
    ],
    [
      'target is history',
      (value: TrajectoryProjectionInput) => {
        value.rows = rows([{ ...row(1), eligibility: 'history' }])
      },
    ],
    [
      'target is control',
      (value: TrajectoryProjectionInput) => {
        value.rows = rows([{ ...row(1), event: event(1, {}, 'x/observer/prepared'), exclusion: 'control' }])
      },
    ],
    [
      'unclassified private row',
      (value: TrajectoryProjectionInput) => {
        value.rows = rows([{ ...row(1), event: event(1, {}, 'x/feedback/rating') }])
      },
    ],
    [
      'source gap',
      (value: TrajectoryProjectionInput) => {
        value.rows = rows([row(2)])
      },
    ],
    [
      'missing target',
      (value: TrajectoryProjectionInput) => {
        value.rows = rows([])
      },
    ],
    [
      'historical first prefix',
      (value: TrajectoryProjectionInput) => {
        value.rows = rows([{ ...row(1), eligibility: 'history' }, row(2)])
        value.range = {
          ...value.range,
          target: {
            ...(value.range.target as NonNullable<TrajectoryProjectionInput['range']['target']>),
            seq: 2,
            integrityDigest: proof(2),
          },
        }
      },
    ],
    [
      'wrong accepted boundary',
      (value: TrajectoryProjectionInput) => {
        value.range = { ...value.range, acceptedThrough: 10 }
      },
    ],
    [
      'target outside fixed cut',
      (value: TrajectoryProjectionInput) => {
        value.range = {
          ...value.range,
          target: {
            ...(value.range.target as NonNullable<TrajectoryProjectionInput['range']['target']>),
            fixedSourceCut: 0,
          },
        }
      },
    ],
  ])('refuses %s without a completed batch', async (_name, mutate) => {
    const value = input([row(1)])
    mutate(value)
    const completed: unknown[] = []
    await expect(
      (async () => {
        for await (const frame of projectTrajectory(value)) if (frame.complete) completed.push(frame.complete)
      })(),
    ).rejects.toThrow()
    expect(completed).toEqual([])
  })

  it('requires proof at an intermediate omitted cut without fabricating it from the target', async () => {
    const values = Array.from(
      { length: 65 },
      (_, i): TrajectorySourceRow =>
        i === 64
          ? row(i + 101)
          : { ...row(i + 101), eligibility: 'history', integrityDigest: i === 63 ? null : proof(i + 101) },
    )
    await expect(collect(input(values, 100))).rejects.toThrow('trajectorySourceProofUnavailable')
  })

  it.each(['rules', 'context', 'implementation', 'privacy'] as const)(
    'refuses unavailable or changed original %s',
    async (kind) => {
      const value = input([row(1)])
      if (kind === 'rules') value.policy = { ...policy(), rulesDigest: 'e'.repeat(64) }
      if (kind === 'context') value.policy = { ...policy(), contextDigest: 'e'.repeat(64) }
      if (kind === 'implementation') value.policy = { ...policy(), implementation: 'unsupported' as never }
      if (kind === 'privacy') value.policy = { ...policy(), privacy: { privateRoots: [], memory: false } }
      await expect(collect(value)).rejects.toThrow()
    },
  )

  it('supports an exact 4 MiB inner event and splits maximum events including wrapper and LF bytes', async () => {
    const base = row(1, { text: '' })
    const size = 4194304 - Buffer.byteLength(jcs(base.event))
    const values = [row(1, { text: 'x'.repeat(size) }), row(2, { text: 'y'.repeat(size) })]
    const frames = await collect(input(values))
    const completed = frames.filter((frame) => frame.complete)
    expect(completed.map((frame) => frame.complete)).toEqual([
      expect.objectContaining({
        fromSeq: 1,
        toSeq: 1,
        payloadBytes: 4194435,
        sourceCount: 1,
        frameCount: 17,
      }),
      expect.objectContaining({
        fromSeq: 2,
        toSeq: 2,
        payloadBytes: 4194435,
        sourceCount: 1,
        frameCount: 17,
      }),
    ])
    for (const batchIndex of [0, 1]) {
      const batch = frames.filter((frame) => frame.batchIndex === batchIndex)
      expect(body(batch).equals(Buffer.from(expectedLine(values[batchIndex] as TrajectorySourceRow)))).toBe(
        true,
      )
      expect(batch.at(-1)?.complete?.payloadDigest).toBe(digest(body(batch)))
    }
    const maxSeq = Number.MAX_SAFE_INTEGER
    const maxBase = row(maxSeq, { text: '' })
    const maxRow = row(maxSeq, { text: 'x'.repeat(4194304 - Buffer.byteLength(jcs(maxBase.event))) })
    const maxInput = input([maxRow])
    maxInput.range = {
      ...maxInput.range,
      target: {
        ...(maxInput.range.target as NonNullable<TrajectoryProjectionInput['range']['target']>),
        fixedSourceCut: maxSeq,
        fixedSourceDigest: proof(maxSeq),
      },
    }
    const maximum = await collect(maxInput)
    expect(maximum.at(-1)?.complete?.payloadBytes).toBe(4194450)
    expect(body(maximum).equals(Buffer.from(expectedLine(maxRow)))).toBe(true)
    await expect(collect(input([row(1, { text: 'x'.repeat(size + 1) })]))).rejects.toThrow()
  })

  it('fills an exact 8 MiB batch across 32 frames and starts the next source row in a new batch', async () => {
    const first = row(1, { text: 'x'.repeat(3 * 1024 * 1024) })
    const third = row(3, { text: 'z'.repeat(2 * 1024 * 1024) })
    const fixed =
      Buffer.byteLength(expectedLine(first)) +
      Buffer.byteLength(expectedLine(row(2, { text: '' }))) +
      Buffer.byteLength(expectedLine(third))
    const second = row(2, { text: 'y'.repeat(8388608 - fixed) })
    const frames = await collect(input([first, second, third, row(4)]))
    const batch = frames.filter((frame) => frame.batchIndex === 0)
    expect(batch).toHaveLength(32)
    expect(batch.every((frame) => frame.bytes.length === 262144)).toBe(true)
    expect(batch.at(-1)?.complete).toEqual({
      fromSeq: 1,
      toSeq: 3,
      sourceCount: 3,
      sourceDigest: proof(3),
      payloadBytes: 8388608,
      payloadDigest: digest(body(batch)),
      frameCount: 32,
    })
    expect(frames.at(-1)?.complete?.fromSeq).toBe(4)
  })

  it('refuses depth and node overflow through the shared full-event bounds', async () => {
    let nested: object = {}
    for (let i = 0; i < 63; i++) nested = { nested }
    for (const data of [nested, { items: Array(65528).fill(null) }]) {
      expect((await collect(input([row(1, data)]))).at(-1)?.complete?.toSeq).toBe(1)
    }
    nested = {}
    for (let i = 0; i < 64; i++) nested = { nested }
    for (const data of [nested, { items: Array(65529).fill(null) }])
      await expect(collect(input([row(1, data)]))).rejects.toThrow()
  })

  it('owns the filtered event and row proof across suspended frame yields', async () => {
    const source = row(1, { text: 'x'.repeat(600_000) })
    const expected = Buffer.from(expectedLine(source))
    const frames: TrajectoryFrame[] = []
    for await (const frame of projectTrajectory(input([source]))) {
      frames.push(frame)
      // A retained source object must not change an already counted event or its cut proof.
      Object.assign(source, { integrityDigest: proof(2) })
      Object.assign(source.event.data as object, { text: 'changed after first frame' })
    }
    expect(body(frames).equals(expected)).toBe(true)
    expect(frames.at(-1)?.complete?.sourceDigest).toBe(proof(1))
  })

  it('drains the source iterator on cancellation and generator return without completing a partial event', async () => {
    for (const mode of ['abort', 'return'] as const) {
      let closed = false
      const abort = new AbortController()
      const value = input([row(1, { text: 'x'.repeat(600_000) })])
      value.signal = abort.signal
      value.rows = (async function* () {
        try {
          yield row(1, { text: 'x'.repeat(600_000) })
        } finally {
          await Promise.resolve()
          closed = true
        }
      })()
      const iterator = projectTrajectory(value)[Symbol.asyncIterator]()
      const first = await iterator.next()
      if (first.done) throw Error('expected partial frame')
      const saved = Buffer.from(first.value.bytes)
      expect(first.value).not.toHaveProperty('complete')
      if (mode === 'abort') {
        abort.abort()
        await expect(iterator.next()).rejects.toThrow()
      } else await iterator.return(undefined)
      expect(closed).toBe(true)
      expect(Buffer.from(first.value.bytes).equals(saved)).toBe(true)
    }
  })

  it('checks pre-abort and cooperative count/emit cancellation and preserves source failures', async () => {
    const abort = new AbortController()
    abort.abort(Error('cancelled before source'))
    const value = input([row(1)])
    await expect(collect({ ...value, signal: abort.signal })).rejects.toThrow('cancelled before source')
    let closed = false
    const failed = {
      ...input([row(1), row(2)]),
      rows: (async function* (): AsyncGenerator<TrajectorySourceRow> {
        try {
          yield row(1)
          throw Error('source failure')
        } finally {
          closed = true
        }
      })(),
    }
    await expect(collect(failed)).rejects.toThrow('source failure')
    expect(closed).toBe(true)
    const controller = new AbortController()
    let clock = 0
    const now = vi.spyOn(performance, 'now').mockImplementation(() => {
      const value = clock
      clock += 6
      if (value === 6) queueMicrotask(() => controller.abort())
      return value
    })
    try {
      closed = false
      const pending = collect({
        ...input([row(1, { text: 'x'.repeat(1_000_000) })]),
        rows: (async function* () {
          try {
            yield row(1, { text: 'x'.repeat(1_000_000) })
          } finally {
            closed = true
          }
        })(),
        signal: controller.signal,
      })
      // The controlled clock schedules cancellation at the first cooperative count yield.
      await expect(pending).rejects.toThrow()
      expect(closed).toBe(true)
    } finally {
      now.mockRestore()
    }
  })
})
