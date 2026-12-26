import { randomUUID } from 'node:crypto'
import type {
  ClientModuleHandoffAdmission,
  ClientModuleHandoffDispatch,
  ClientModuleHandoffRequest,
} from '@agnes/daemon-admin/packages/index'
import type { BoundWakeTarget, CommitHandoffWake } from '@agnes/daemon-foundation/jobs/bound-wakes'
import type { JobsRepo } from '@agnes/daemon-foundation/jobs/repo'
import type { TaskHandoff, TaskHandoffs } from '@agnes/daemon-foundation/storage/task-handoffs'
import type { CommandQueue } from '@agnes/daemon-rpc/local/command-queue'
import { HANDOFF_SESSION_PREFIX } from '@agnes/host'
import { type ClientModuleHandoffResult, inspectJsonData, jcs, rpcError, sha256Hex } from '@agnes/protocol'

export type Handoff = TaskHandoff<ClientModuleHandoffRequest>
const RETRYABLE_WAKE = 'HANDOFF_WAKE_FAILED'
const NO_FIRST_SLOT = 'HANDOFF_FIRST_INPUT_TAKEN'
const target = (task: Handoff) => ({ sessionId: task.sessionId, workspaceId: task.workspaceId })
const hash = (value: unknown) => sha256Hex(jcs(value))

function failure(error: unknown) {
  if (!error || typeof error !== 'object' || !('data' in error)) return undefined
  const { data } = error
  if (!data || typeof data !== 'object') return undefined
  return {
    code: 'code' in data ? data.code : undefined,
    preDispatch: '_servicePhase' in data && data._servicePhase === 'pre-dispatch',
  }
}

export type TaskHandoffEngine = {
  execute: ClientModuleHandoffDispatch
  registerWake(
    binding: BoundWakeTarget['binding'],
    wakeId: string,
    authorize: (request: ClientModuleHandoffRequest) => Promise<ClientModuleHandoffAdmission>,
    commit: CommitHandoffWake,
  ): Promise<void>
  inputAdmission(sessionId: string, input: unknown): boolean
  available(task: Handoff): boolean
  pending(sessionId: string): Handoff | undefined
  wake(sessionId: string, wakeId: string): Handoff | undefined
  complete(task: Handoff, wakeId: string): void
  refuse(task: Handoff, code: string): Handoff
}

type TaskHandoffDependencies = {
  store: TaskHandoffs<ClientModuleHandoffRequest>
  jobs: JobsRepo
  queue: CommandQueue
  prepare(
    request: ClientModuleHandoffRequest,
    taskRef: string,
    admission: ClientModuleHandoffAdmission,
    signal: AbortSignal,
  ): Promise<unknown>
  resolveTarget(
    request: ClientModuleHandoffRequest,
  ): Promise<Pick<Handoff, 'cwd' | 'workspaceId' | 'agentDigest'>>
  open(task: Handoff, signal: AbortSignal): Promise<void>
  available(task: Handoff): boolean
  inspectInput(task: Handoff): Promise<{ commandId?: string } | null>
  start(task: Handoff, admission: ClientModuleHandoffAdmission, signal: AbortSignal): Promise<unknown>
}

export function createTaskHandoffEngine(deps: TaskHandoffDependencies): TaskHandoffEngine {
  const { store, jobs } = deps
  const dispatching = new Set<string>()
  const reclaiming = new Set<string>()
  const reconcile = (task: Handoff) => reconcileTask(task, store, jobs, dispatching)
  const receipt = (task: Handoff) => taskReceipt(task, deps.queue, deps.available)
  const refuse = (task: Handoff, code: string): Handoff => {
    const next: Handoff = { ...task, phase: 'refused', code }
    store.save(next)
    return next
  }
  async function advance(task: Handoff, admission: ClientModuleHandoffAdmission, signal: AbortSignal) {
    task = reconcile(task)
    if (task.phase === 'refused' && task.wakeId && task.code === RETRYABLE_WAKE && deps.available(task)) {
      const wakeId = task.wakeId
      return admission.withAuthorization(async () => {
        // Core serializes a writer already past admission with our emptiness check.
        // New ordinary inputs remain blocked until this retry has committed or failed.
        reclaiming.add(task.key)
        try {
          const first = await deps.inspectInput(task)
          if (first?.commandId === wakeId) {
            const completed: Handoff = { ...task, phase: 'completed', wakeId }
            store.save(completed)
            return receipt(completed)
          }
          if (first) return receipt(refuse(task, NO_FIRST_SLOT))
          const queued: Handoff = { ...task, phase: 'queued', wakeId }
          return jobs.retryBoundWake(wakeId, task.sessionId, () => store.save(queued))
            ? receipt(queued)
            : receipt(task)
        } finally {
          reclaiming.delete(task.key)
        }
      })
    }
    if (task.phase !== 'reserved') return receipt(task)
    try {
      // Opening is the normal session path and commits its native ownership before publishing.
      await admission.start.revalidate()
      await deps.open(task, signal)
      await admission.start.revalidate()
    } catch (error) {
      const code = failure(error)?.code
      if (
        code === 'CAPABILITY_DENIED' ||
        code === 'SEMANTIC_REJECTED' ||
        code === 'BUNDLE_UNAVAILABLE' ||
        code === 'WORKSPACE_INVALID' ||
        code === 'ID_CONFLICT'
      )
        return receipt(refuse(task, 'HANDOFF_TARGET_UNAVAILABLE'))
      throw error
    }
    dispatching.add(task.key)
    store.save({ ...task, phase: 'dispatching' })
    try {
      await deps.start(task, admission, signal)
      const current = store.task(task.key) ?? task
      return receipt(current.phase === 'dispatching' ? refuse(current, 'HANDOFF_WAKE_NOT_QUEUED') : current)
    } catch (error) {
      const current = store.task(task.key) ?? task
      if (current.phase !== 'dispatching') return receipt(current)
      if (failure(error)?.preDispatch) {
        store.save(task)
        if (failure(error)?.code === 'CAPABILITY_DENIED') {
          try {
            await admission.start.revalidate()
          } catch (authorityError) {
            if (failure(authorityError)?.code === 'CAPABILITY_DENIED')
              return receipt(refuse(task, 'HANDOFF_TARGET_REVOKED'))
            return receipt(task)
          }
          return receipt(refuse(task, 'HANDOFF_TARGET_UNAVAILABLE'))
        }
        throw error
      }
      const uncertain: Handoff = { ...current, phase: 'unknown' }
      store.save(uncertain)
      return receipt(uncertain)
    } finally {
      dispatching.delete(task.key)
    }
  }
  const execute: ClientModuleHandoffDispatch = async (request, admission) => {
    const { actor, profileId, rowId, action, packageName, approvalId, bindingDigest, operationId, taskRef } =
      request
    const scope = [profileId, actor, rowId, packageName, action.id]
    const operationKey = hash([...scope, approvalId, bindingDigest, operationId])
    const remembered = store.operation(operationKey)
    if (taskRef === undefined)
      return remembered
        ? receipt(reconcile(remembered.task))
        : { state: 'refused', code: 'HANDOFF_NOT_FOUND' }
    const locale = request.locale ?? 'en'
    const key = hash([...scope, taskRef])
    return deps.queue.run(`handoff-operation:${operationKey}`, new AbortController().signal, (signal) =>
      deps.queue.run(`handoff-task:${key}`, signal, async (taskSignal) => {
        const current = store.operation(operationKey)
        if (current) {
          if (current.task.taskRef !== taskRef)
            return { state: 'refused', code: 'HANDOFF_OPERATION_CONFLICT' }
          return advance(current.task, admission, taskSignal)
        }
        let task = store.task(key)
        if (task && (task.request.approvalId !== approvalId || task.request.bindingDigest !== bindingDigest))
          return { state: 'refused', code: 'HANDOFF_SCOPE_CHANGED' }
        if (!task) {
          const prepared = inspectJsonData(await deps.prepare(request, taskRef, admission, taskSignal), 65536)
          const value = prepared.ok ? prepared.value : null
          if (
            !value ||
            typeof value !== 'object' ||
            Array.isArray(value) ||
            typeof value.title !== 'string' ||
            !value.title.trim() ||
            Array.from(value.title.trim()).length > 80 ||
            /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value.title) ||
            !value.input ||
            typeof value.input !== 'object' ||
            Array.isArray(value.input)
          )
            return { state: 'refused', code: 'HANDOFF_PREPARATION_REFUSED' }
          const resolved = await admission.withAuthorization(() => deps.resolveTarget(request))
          task = {
            key,
            sessionId: `${HANDOFF_SESSION_PREFIX}${randomUUID()}`,
            taskRef,
            ...resolved,
            title: value.title,
            input: value.input,
            proof: admission.start.proof,
            request,
            phase: 'reserved',
          }
        }
        store.bind(operationKey, locale, task)
        return advance(task, admission, taskSignal)
      }),
    )
  }
  return {
    execute,
    async registerWake(
      binding: BoundWakeTarget['binding'],
      wakeId: string,
      authorize: (request: ClientModuleHandoffRequest) => Promise<ClientModuleHandoffAdmission>,
      commit: CommitHandoffWake,
    ): Promise<void> {
      const pending = () => {
        const task = store.session(binding.sessionId)
        if (
          !task ||
          task.proof.packageId !== binding.producerPackageId ||
          task.proof.extension !== binding.producerOwner ||
          task.proof.integrity !== binding.producerIntegrity ||
          !deps.available(task) ||
          (task.phase !== 'dispatching' && !('wakeId' in task && task.wakeId === wakeId))
        )
          throw rpcError('CAPABILITY_DENIED')
        return task
      }
      const admission = await authorize(pending().request)
      await admission.withAuthorization(async () => {
        const task = pending()
        commit(() => {
          if (task.phase === 'dispatching') store.save({ ...task, phase: 'queued', wakeId })
        })
      })
    },
    inputAdmission(sessionId: string, input: unknown): boolean {
      if (!input || typeof input !== 'object' || !('first' in input)) return false
      const task = store.session(sessionId)
      if (!task) return input.first === false
      if (input.first === true)
        return (
          task.phase === 'queued' &&
          'commandId' in input &&
          input.commandId === task.wakeId &&
          deps.available(task)
        )
      // A retry is holding the slot while Core decides whether it really is still empty.
      if (reclaiming.has(task.key)) return false
      const { phase } = reconcile(task)
      return phase === 'completed' || phase === 'refused' || phase === 'unknown'
    },
    available: deps.available,
    pending(sessionId) {
      const task = store.session(sessionId)
      if (!task) return undefined
      const current = reconcile(task)
      return current.phase === 'reserved' || current.phase === 'dispatching' || current.phase === 'queued'
        ? current
        : undefined
    },
    wake(sessionId: string, wakeId: string): Handoff | undefined {
      const task = store.session(sessionId)
      return task && 'wakeId' in task && task.wakeId === wakeId ? task : undefined
    },
    complete(task: Handoff, wakeId: string): void {
      store.save({ ...task, phase: 'completed', wakeId })
    },
    refuse,
  }
}

function reconcileTask(
  task: Handoff,
  store: TaskHandoffs<ClientModuleHandoffRequest>,
  jobs: JobsRepo,
  dispatching: ReadonlySet<string>,
): Handoff {
  let next = task
  if (task.phase === 'dispatching' && !dispatching.has(task.key)) next = { ...task, phase: 'unknown' }
  if (task.phase === 'queued') {
    const job = jobs.get(task.wakeId)
    if (!job) {
      if (!dispatching.has(task.key)) next = { ...task, phase: 'unknown' }
    } else {
      const result = job.result as { reason?: string; code?: string } | undefined
      if (result?.reason === 'delivered') next = { ...task, phase: 'completed' }
      else if (
        result?.reason === 'refused' ||
        job.status === 'dead' ||
        job.status === 'failed' ||
        job.status === 'cancelled'
      )
        next = { ...task, phase: 'refused', code: result?.code ?? RETRYABLE_WAKE }
    }
  }
  if (next !== task) store.save(next)
  return next
}

function taskReceipt(
  task: Handoff,
  queue: CommandQueue,
  available: (task: Handoff) => boolean,
): ClientModuleHandoffResult {
  switch (task.phase) {
    case 'reserved':
      return queue.busy(`handoff-task:${task.key}`)
        ? { state: 'pending' }
        : { state: 'pending', code: 'HANDOFF_RETRY_START' }
    case 'dispatching':
      return { state: 'pending', ...target(task) }
    case 'refused':
      return { state: 'refused', ...(available(task) ? target(task) : {}), code: task.code }
    case 'queued':
      return { state: 'queued', ...target(task) }
    case 'completed':
      return { state: 'completed', ...target(task) }
    case 'unknown':
      return { state: 'unknown', ...target(task) }
  }
}
