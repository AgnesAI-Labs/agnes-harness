/** The verified head the source probe reads; `preparedIds` stays part of the continuity witness. */
export type ObserverPolicyRecoveryHead = {
  seq: number
  streamId: string
  policyRevision: number
  authoritySeq: number
  preparedIds: readonly string[]
}
type Owner = { generation: number; link: object }
type SourceState = { state: 'continuous' | 'continuationRequired' | 'continuityUnavailable' }

/**
 * Read-only source probe: the head names a stream, and the continuity witness says whether this home's
 * view of it is continuous. It restores no grant and never mints a source grant, selection or time.
 */
export async function probeObserverPolicySource(options: {
  signal: AbortSignal
  owner(): Owner | undefined
  current(): boolean
  head(): Promise<ObserverPolicyRecoveryHead>
  continuity(): Promise<SourceState>
}): Promise<SourceState> {
  const origin = options.owner()
  const stable = () => {
    options.signal.throwIfAborted()
    const current = options.owner()
    return (
      !!origin &&
      current?.link === origin.link &&
      current.generation === origin.generation &&
      options.current()
    )
  }
  if (!stable()) throw Error('observerOwnerChanged')
  const first = await options.head()
  if (!first.streamId) return { state: 'continuityUnavailable' }
  const continuity = await options.continuity()
  if (!stable()) throw Error('observerOwnerChanged')
  return continuity
}

/**
 * After a verified context, the warm source state of one ordinary session while channel 1 is enabled:
 * session snapshots and OTLP activation read it. Local usage recording holds no grant and needs none.
 */
export function createObserverPolicySourceRecovery(ctx: {
  options: import('./observer-policy-runtime.js').RuntimeOptions
  live: import('./observer-policy-runtime.js').RuntimeLive
  source: import('./observer-policy-runtime.js').RuntimeSource
  disabled: boolean
  invalidOverride: boolean
  denied(id: string, channel: 'otlp'): boolean
}) {
  const { options, live, source, disabled, invalidOverride, denied } = ctx
  const { state, pool, signal, storage } = options
  return async (id: string) => {
    if (!live.policy?.channels.otlp.enabled) return
    if (disabled || invalidOverride) return
    // A4: nothing is opened for an id with no active ordinary owner, such as a live child.
    if (!state.sessionOwnership.resolve(id)?.active) return
    const origin = pool.businessWorker(),
      warm = source.get(id)
    if (!origin || warm?.generation === origin.generation) return
    if (!source.has(id) && source.size >= 1024) return
    await options.withSourceBudget(id, signal, async (caller) => {
      await options.session(id, caller)
      const proof = await probeObserverPolicySource({
        signal: caller,
        current: () =>
          !!live.policy && !denied(id, 'otlp') && storage.isCurrent(live.policy, 'otlp', live.policyHead),
        owner: () => pool.businessWorker(),
        head: () => options.head(id, caller, origin),
        continuity: () => options.inspectContinuity(id, caller),
      })
      if (
        pool.businessWorker()?.link !== origin.link ||
        pool.businessWorker()?.generation !== origin.generation
      )
        throw Error('observerOwnerChanged')
      source.set(id, { generation: origin.generation, state: proof.state })
    })
  }
}
