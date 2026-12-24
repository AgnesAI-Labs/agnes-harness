import { randomUUID } from 'node:crypto'
import type { PersistenceMetadataNamespace } from '@agnes/extension-api'
import type { BillingRow } from '@agnes/extension-api/seams'
import type { Billing, JsonValue, PackageModelUsageResult, TokenCounts } from '@agnes/protocol'

const DAY_MS = 86_400_000
/** Daily totals older than this are deleted. */
const RETENTION_DAYS = 90
/** What the plugin details page shows. */
const SHOWN_DAYS = 30
/** Longer than any call may run, so an entry this old has certainly ended. */
const ABANDONED_MS = 60 * 60_000

type Counted = Pick<TokenCounts, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>

/** One call about to be sent, with what it is expected to use. */
export type PluginModelCallRecord = Readonly<{
  packageId: string
  rowId: string
  route: string
  model: string
  tokens: TokenCounts
}>
/** How a call that may have reached the vendor ended. Without `billing` its cost is unknown. */
export type PluginModelSpend = Readonly<{
  tokens: TokenCounts
  credits?: number
  creditSource: 'gateway' | 'estimated' | 'unknown'
  billing?: Billing
  interrupted: boolean
}>

type Pending = PluginModelCallRecord & Readonly<{ startedAt: number; owner: JsonValue }>
type DayTotal = Counted &
  Readonly<{
    day: string
    packageId: string
    route: string
    model: string
    calls: number
    usdMicros: number
    unpricedCalls: number
  }>
type ModelTotal = Omit<DayTotal, 'day' | 'packageId'>

const PENDING = 'call:'
const TOTAL = 'day:'
const dayOf = (time: number) => new Date(time).toISOString().slice(0, 10)

/**
 * What background model calls of plugins cost, by plugin, day and model. Host-owned: plugins have no
 * port to it. A call is written down before it is sent and moved into the daily total, once, when it
 * ends; a call whose process died is counted later from its estimate, with an unknown cost.
 */
export class PluginModelUsage {
  private self: Promise<JsonValue> | undefined

  constructor(
    private readonly input: Readonly<{
      store: PersistenceMetadataNamespace
      clock(): number
      /** The identity of this process, and whether the process of an earlier identity is gone. */
      processOwner(): Promise<JsonValue>
      processGone(owner: JsonValue): Promise<boolean>
      bill(row: BillingRow): Promise<void>
      warn(message: string, error: unknown): void
    }>,
  ) {}

  /** Records a call that is about to be sent; a failure here means the call must not be sent. */
  async begin(call: PluginModelCallRecord): Promise<string> {
    this.self ??= this.input.processOwner()
    const owner = await this.self
    const id = randomUUID()
    const pending: Pending = { ...call, startedAt: this.input.clock(), owner }
    this.input.store.set(`${PENDING}${id}`, pending)
    return id
  }

  /** Forgets a call that certainly did not leave. */
  discard(id: string): void {
    this.attempt(() => this.input.store.delete(`${PENDING}${id}`))
  }

  /** Moves a call into its daily total. The result stands even when the total cannot be written. */
  settle(id: string, spend: PluginModelSpend): void {
    let call: Pending | undefined
    this.attempt(() => {
      call = this.count(id, spend)
    })
    if (call) this.bill(id, call, spend)
  }

  /** Counts calls whose process ended before it could settle them, and drops expired totals. */
  async sweep(): Promise<void> {
    try {
      const { store, clock } = this.input
      const now = clock()
      const oldest = dayOf(now - RETENTION_DAYS * DAY_MS)
      for (const { key, value } of store.entries()) {
        if (key.startsWith(TOTAL) && (value as DayTotal).day < oldest) store.delete(key)
        if (!key.startsWith(PENDING)) continue
        const pending = value as Pending
        const ended = now - pending.startedAt > ABANDONED_MS || (await this.input.processGone(pending.owner))
        if (ended)
          this.settle(key.slice(PENDING.length), {
            tokens: pending.tokens,
            creditSource: 'unknown',
            interrupted: true,
          })
      }
    } catch (error) {
      this.input.warn('plugin model usage sweep failed', error)
    }
  }

  /** The last 30 days of one plugin, one row per model, the most used first. */
  async read(packageId: string): Promise<PackageModelUsageResult> {
    await this.sweep()
    const since = dayOf(this.input.clock() - (SHOWN_DAYS - 1) * DAY_MS)
    const totals = new Map<string, ModelTotal>()
    for (const { key, value } of this.input.store.entries()) {
      if (!key.startsWith(TOTAL)) continue
      const { day, packageId: owner, ...row } = value as DayTotal
      if (owner !== packageId || day < since) continue
      const id = JSON.stringify([row.route, row.model])
      const sum = totals.get(id)
      totals.set(id, sum ? { ...row, ...added(sum, row) } : row)
    }
    return { days: SHOWN_DAYS, models: [...totals.values()].sort((a, b) => b.calls - a.calls) }
  }

  /** Removes the entry and adds it to its day in one transaction, so a call is never counted twice. */
  private count(id: string, spend: PluginModelSpend): Pending | undefined {
    const { store } = this.input
    return store.transaction(() => {
      const key = `${PENDING}${id}`
      const call = store.get(key) as Pending | undefined
      if (!call) return undefined
      const { packageId, route, model } = call
      const day = dayOf(call.startedAt)
      const totalKey = `${TOTAL}${JSON.stringify([day, packageId, route, model])}`
      const { input, output, cacheRead, cacheWrite } = spend.tokens
      const one = {
        calls: 1,
        input,
        output,
        cacheRead,
        cacheWrite,
        usdMicros: spend.billing?.usdMicros ?? 0,
        unpricedCalls: spend.billing ? 0 : 1,
      }
      const previous = store.get(totalKey) as DayTotal | undefined
      store.set(totalKey, { day, packageId, route, model, ...(previous ? added(previous, one) : one) })
      store.delete(key)
      return call
    })
  }

  /** Reports the call to the deployment's billing, which may be more than the local totals. */
  private bill(id: string, call: Pending, spend: PluginModelSpend): void {
    const { tokens, credits, creditSource, billing, interrupted } = spend
    void Promise.resolve()
      .then(() =>
        this.input.bill({
          sessionKey: `plugin:${call.rowId}`,
          lane: 'main',
          turn: 0,
          step: 0,
          caller: call.rowId,
          purpose: 'side-call',
          effectId: `plugin-model:${id}`,
          route: call.route,
          model: call.model,
          tokens,
          ...(credits === undefined ? {} : { credits }),
          creditSource,
          ...(billing ? { billing } : {}),
          interrupted,
        }),
      )
      .catch((error: unknown) => this.input.warn('plugin model billing failed', error))
  }

  private attempt(write: () => void): void {
    try {
      write()
    } catch (error) {
      this.input.warn('plugin model usage write failed', error)
    }
  }
}

type Sum = Counted & Readonly<{ calls: number; usdMicros: number; unpricedCalls: number }>
function added(a: Sum, b: Sum): Sum {
  return {
    calls: a.calls + b.calls,
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    usdMicros: a.usdMicros + b.usdMicros,
    unpricedCalls: a.unpricedCalls + b.unpricedCalls,
  }
}
