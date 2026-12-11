import {
  assertHostPublication,
  type Host,
  HostDependencyMissing,
  HostPublicationError,
  type PluginGenerationStatus,
} from '@agnes/host'
import {
  encodeRuntimeTargetArtifact,
  type RuntimeConvergenceReport,
  type RuntimeTarget,
  type RuntimeTargetArtifact,
} from '@agnes/plugin-runtime/host'
import { adaptRuntimeStaleFrame, type VerifiedRuntimeTargetDelivery } from './runtime-target-artifact.js'

export type RuntimeTargetApplyPort<Result = void> = Readonly<{
  applyRuntimeTarget(target: RuntimeTarget): Result | PromiseLike<Result>
  pluginGenerationStatus?(): PluginGenerationStatus
  runtimeTargetSnapshot?(): RuntimeTarget
}>

export type RuntimeTargetSlotOutcome<Result = void> =
  | Readonly<{
      status: 'applied'
      artifact: RuntimeTargetArtifact
      /** False when this digest is already the live target and Host does not need another apply. */
      changed: boolean
      value: Result
    }>
  | Readonly<{
      status: 'failed'
      artifact: RuntimeTargetArtifact
      error: unknown
    }>
  | Readonly<{
      status: 'superseded'
      artifact: RuntimeTargetArtifact
      supersededBy: string
    }>

export type RuntimeTargetSlot<Result = void> = Readonly<{
  /**
   * Verify and enqueue one complete runtime.stale frame. Host applies are serialized; while one is
   * running, only the most recently offered distinct target remains queued.
   */
  offer(frame: unknown): Promise<RuntimeTargetSlotOutcome<Result>>
  /** Latest desired delivery and retained session generations have independent lifetimes. */
  generations(): PluginGenerationStatus | undefined
}>

type Waiter<Result> = (outcome: RuntimeTargetSlotOutcome<Result>) => void

type TargetEntry<Result> = {
  readonly delivery: VerifiedRuntimeTargetDelivery
  readonly waiters: Waiter<Result>[]
}

type AppliedTarget<Result> = Readonly<{
  digest: string
  value: Result
}>

class LatestRuntimeTargetSlot<Result> implements RuntimeTargetSlot<Result> {
  readonly #port: RuntimeTargetApplyPort<Result>
  #active: TargetEntry<Result> | undefined
  #pending: TargetEntry<Result> | undefined
  #applied: AppliedTarget<Result> | undefined
  #draining = false

  constructor(port: RuntimeTargetApplyPort<Result>) {
    this.#port = port
  }

  generations(): PluginGenerationStatus | undefined {
    return this.#port.pluginGenerationStatus?.()
  }

  #isCurrent(digest: string): boolean {
    const target = this.#port.runtimeTargetSnapshot?.()
    return target ? encodeRuntimeTargetArtifact(target).digest === digest : this.#applied?.digest === digest
  }

  offer(frame: unknown): Promise<RuntimeTargetSlotOutcome<Result>> {
    let delivery: VerifiedRuntimeTargetDelivery
    try {
      // The delivery adapter validates the envelope and owns immutable artifact/target snapshots
      // before this method returns control to the caller.
      delivery = adaptRuntimeStaleFrame(frame)
    } catch (error) {
      return Promise.reject(error)
    }

    return new Promise<RuntimeTargetSlotOutcome<Result>>((resolve) => {
      const digest = delivery.artifact.digest

      if (this.#active?.delivery.artifact.digest === digest) {
        // A repeat of the target currently being applied is the newest desired value. Any different
        // queued target is therefore stale, even though this apply itself does not need to restart.
        this.#supersedePending(digest)
        this.#active.waiters.push(resolve)
        return
      }

      if (this.#pending?.delivery.artifact.digest === digest) {
        this.#pending.waiters.push(resolve)
        return
      }

      if (!this.#active && !this.#pending && this.#applied?.digest === digest && this.#isCurrent(digest)) {
        resolve(
          Object.freeze({
            status: 'applied',
            artifact: delivery.artifact,
            changed: false,
            value: this.#applied.value,
          }),
        )
        return
      }

      this.#supersedePending(digest)
      this.#pending = { delivery, waiters: [resolve] }
      this.#startDrain()
    })
  }

  #supersedePending(supersededBy: string): void {
    const pending = this.#pending
    if (!pending) return
    this.#pending = undefined
    this.#finish(
      pending,
      Object.freeze({
        status: 'superseded',
        artifact: pending.delivery.artifact,
        supersededBy,
      }),
    )
  }

  #startDrain(): void {
    if (this.#draining) return
    this.#draining = true
    void this.#drain()
  }

  async #drain(): Promise<void> {
    try {
      while (this.#pending) {
        const entry = this.#pending
        this.#pending = undefined
        this.#active = entry
        const digest = entry.delivery.artifact.digest
        const alreadyApplied = this.#applied

        if (alreadyApplied?.digest === digest && this.#isCurrent(digest)) {
          this.#finish(
            entry,
            Object.freeze({
              status: 'applied',
              artifact: entry.delivery.artifact,
              changed: false,
              value: alreadyApplied.value,
            }),
          )
          this.#active = undefined
          continue
        }

        try {
          const value = await this.#port.applyRuntimeTarget(entry.delivery.target)
          this.#applied = Object.freeze({ digest, value })
          this.#finish(
            entry,
            Object.freeze({
              status: 'applied',
              artifact: entry.delivery.artifact,
              changed: true,
              value,
            }),
          )
        } catch (error) {
          this.#finish(entry, Object.freeze({ status: 'failed', artifact: entry.delivery.artifact, error }))
        } finally {
          this.#active = undefined
        }
      }
    } finally {
      this.#draining = false
      // Defensive against a reentrant offer from an unusual thenable/failure object while the final
      // loop iteration is settling. Normal Promise continuations already observe draining=true.
      if (this.#pending) this.#startDrain()
    }
  }

  #finish(entry: TargetEntry<Result>, outcome: RuntimeTargetSlotOutcome<Result>): void {
    for (const resolve of entry.waiters.splice(0)) resolve(outcome)
  }
}

/**
 * The slot's port over a Host. Each application runs inside `track`. A bundled app whose row the target drops
 * stops before the Host applies the target, rather than once the target's generation has been built.
 */
export function hostRuntimeTargetPort(
  host: Host,
  track: <T>(apply: () => Promise<T>) => Promise<T>,
): RuntimeTargetApplyPort<RuntimeConvergenceReport> {
  if (typeof host.applyRuntimeTarget !== 'function')
    throw new Error('E_RUNTIME_TARGET_UNAVAILABLE: Host has no runtime target publisher')
  return Object.freeze({
    async applyRuntimeTarget(target) {
      const report = await track(async () => {
        await host.profileServices?.managed?.retireDropped(target.tree.rows)
        return host.applyRuntimeTarget(target)
      })
      assertHostPublication(report.publication)
      // Host-local per-composition diagnostics must not extend the closed wire report schema.
      return { hash: report.hash, ok: report.ok, rows: report.rows }
    },
    ...(host.runtimeTargetSnapshot ? { runtimeTargetSnapshot: host.runtimeTargetSnapshot.bind(host) } : {}),
    ...(host.pluginGenerationStatus
      ? { pluginGenerationStatus: host.pluginGenerationStatus.bind(host) }
      : {}),
  })
}

export function createRuntimeTargetSlot<Result = void>(
  port: RuntimeTargetApplyPort<Result>,
): RuntimeTargetSlot<Result> {
  return new LatestRuntimeTargetSlot(port)
}

export function runtimeTargetFailurePhase(error: unknown): string {
  if (error instanceof HostDependencyMissing) return 'dependency-missing'
  return (error instanceof HostPublicationError ? error.report.failurePhase : undefined) ?? 'apply'
}

/** Preserve the plugin's original refusal through Host transaction wrappers; the admin redacts it. */
export function runtimeTargetFailureMessage(error: unknown): string {
  const missingServices =
    error instanceof HostDependencyMissing
      ? error.missingServices
      : error instanceof HostPublicationError
        ? error.report.missingServices
        : undefined
  // The supervisor attributes these observations against the qualified target's row declarations.
  if (missingServices?.length) return JSON.stringify(missingServices)
  const seen = new Set<unknown>()
  let cause: unknown = error
  for (let depth = 0; depth < 8 && cause instanceof Error && !seen.has(cause); depth++) {
    seen.add(cause)
    const next: unknown = cause instanceof AggregateError ? cause.errors[0] : cause.cause
    if (next === undefined) break
    cause = next
  }
  return cause instanceof Error ? cause.message : String(cause)
}
