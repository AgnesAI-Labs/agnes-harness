import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { inspectJsonData, jcs, sha256Hex } from '@agnes/protocol'
import { readOtlpConfiguration } from '../../src/supervisor/observer-otlp-policy.js'
import { createObserverOtlpRuntime } from '../../src/supervisor/observer-otlp-runtime.js'

/** Owning-protocol fixture only; it supplies no production source/provider permission proof. */
export async function otlpOwnerFixture(
  retire?: () => Promise<void>,
  child?: {
    binding: { parentSessionId: string; childIncarnation: string }
    /** The Host refuses this child's turn root admission (it is no longer the same live child). */
    refuseTurn?: () => boolean
  },
) {
  const home = await mkdtemp(join(tmpdir(), 'otlp-owner-contract-'))
  await writeFile(
    join(home, 'observability.json'),
    JSON.stringify({ enabled: true, endpoint: 'http://collector.invalid', batchSize: 1 }),
    { mode: 0o600 },
  )
  const hash = 'a'.repeat(64),
    configuration = readOtlpConfiguration(home)!
  let grant = {
    channel: 'otlp' as const,
    destinationId: configuration.destinationId,
    streamId: hash,
    epoch: 1,
    policyRevision: 3,
    rulesDigest: hash,
    grantCut: 5,
    rulesEventSeq: 2,
    continuityId: hash,
  }
  const rows = new Map<string, unknown>(),
    delivered: { seq: number; completion?: string; revision?: unknown }[] = []
  const index = {
    get: async <T>(key: string) => structuredClone(rows.get(key)) as T | undefined,
    set: async (key: string, value: unknown) => {
      if (!inspectJsonData(value, 1024 * 1024).ok) throw Error('invalid indexed JSON')
      if (value === null) rows.delete(key)
      else rows.set(key, structuredClone(value))
    },
    next: async <T>(prefix: string, after?: string) =>
      [...rows.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .find(([key]) => key.startsWith(prefix) && (!after || key > after)) as [string, T] | undefined,
    transaction: async <T>(work: () => Promise<T>) => work(),
  }
  let originalExited!: (value: boolean) => void
  const exit = new Promise<boolean>((resolve) => {
    originalExited = resolve
  })
  /** The Worker's reply to a scope control or a page delivery instead of the default acknowledgment. */
  let control: ((value: Record<string, unknown>) => Promise<unknown> | undefined) | undefined,
    delivery: (() => Promise<unknown>) | undefined
  const worker = {
    generation: 1,
    link: {
      command: async (_method: string, value: Record<string, unknown>) => {
        const reply = control?.(value)
        if (reply) return reply
        if (value.operation === 'retire') await retire?.()
        const { descriptor: _, ...ack } = value
        return ack
      },
    },
  }
  const policy = { policyNamespaceId: hash, channels: { otlp: { routeGeneration: 3 } } }
  let head = 6,
    grants = 1,
    waited = false,
    turnStart = 7,
    runtime: ReturnType<typeof createObserverOtlpRuntime>,
    /** Answers (or fails) the Host side of a turn-scope admission instead of the default proof. */
    scopeRoot: ((verified: Record<string, unknown>) => unknown) | undefined
  const proof = () => ({ throughSeq: head, integrityDigest: hash })
  const cut = (sourceCut: number) => ({
    streamId: hash,
    turnId: sha256Hex(jcs([hash, turnStart])),
    turnStartSeq: turnStart,
    sourceCut,
    rulesDigest: hash,
  })
  const roots: unknown[] = [],
    released: string[] = []
  const backend = async (_id: string | undefined, operation: string, input: unknown) => {
    if (operation === 'otlp.root') roots.push(input)
    if (operation === 'otlp.root' && child?.refuseTurn?.() && (input as { turnId?: string }).turnId)
      return { supported: false }
    if (operation === 'otlp.root') {
      const verified = {
        supported: true,
        ...proof(),
        startDigest: hash,
        otlpGrants: grants,
        sourceBinding: hash,
        grantActorDigest: hash,
        grant,
      }
      return scopeRoot && (input as { turnId?: unknown }).turnId ? scopeRoot(verified) : verified
    }
    if (operation !== 'deliver') throw Error('unexpected source operation')
    if (delivery) return delivery()
    const wire = (input as { otlpJobs: { jobId: string; sourceSeq: number; completion?: string }[] })
      .otlpJobs[0]!
    await runtime.request('s', 'export-admission', { jobs: [wire.jobId], seqs: [wire.sourceSeq] }, worker)
    const page = (await runtime.request('s', 'otlp.page', { ...wire, ordinal: 0, limit: 64 }, worker)) as {
      revision?: unknown
    }
    delivered.push({
      seq: wire.sourceSeq,
      ...(wire.completion ? { completion: wire.completion } : {}),
      ...(page.revision ? { revision: page.revision } : {}),
    })
    return {}
  }
  runtime = createObserverOtlpRuntime({
    home,
    ownerGeneration: 'owner',
    pool: {
      businessWorker: () => worker,
      waitForGenerationExit: () => exit,
    } as never,
    signal: new AbortController().signal,
    backend,
    source: (_id, signal, work) => work(signal),
    policy: () =>
      ({
        otlpCandidate: () => ({ grant, policy, worker, host: hash }),
        acknowledgeCaptureFence: async () => {},
        releaseChild: (id: string) => released.push(id),
      }) as never,
    usage: () =>
      ({
        otlpIndex: async () => ({ generation: 'g', index }),
        canonical: async (input: { sourceCut: number }) => {
          if (input.sourceCut === 10 && !waited) {
            waited = true
            while (runtime.health().scopes) await setImmediate()
          }
          return {
            cut: cut(input.sourceCut),
            projectionGeneration: 'g',
            sourceProof: proof(),
            entries: [8, 10].includes(input.sourceCut) ? [{ call: { seq: 8, effectId: 'synthetic' } }] : [],
          }
        },
      }) as never,
  })
  runtime.beforeProjectionOpen('g')
  await runtime.activate('s', grant, undefined, child?.binding)
  return {
    home,
    runtime,
    roots,
    released,
    grant: () => grant,
    /** A new own grant row: the next activation's grant and root proof. */
    regrant: (value: typeof grant) => {
      grant = value
      grants++
    },
    originalExited,
    delivered,
    proof,
    setHead: (value: number) => {
      head = value
    },
    setScopeRoot: (value: typeof scopeRoot) => {
      scopeRoot = value
    },
    setControl: (value: typeof control) => {
      control = value
    },
    setDelivery: (value: typeof delivery) => {
      delivery = value
    },
    /** The logical turn every later canonical cut belongs to. */
    setTurnStart: (value: number) => {
      turnStart = value
    },
    /** The cut-10 canonical read no longer waits for every scope to retire. */
    noRevisionWait: () => {
      waited = true
    },
    close: () => rm(home, { recursive: true, force: true }),
  }
}
