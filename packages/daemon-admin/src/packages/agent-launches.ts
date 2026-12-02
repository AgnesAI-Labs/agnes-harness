import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { PackageError, withLock } from '@agnes/package-manager'
import {
  type AgentPlan,
  type ApplicationState,
  jcs,
  parseAgentRef,
  publicErrorSubjects,
} from '@agnes/protocol'
import { applicationLaunchChanges, applicationLaunchConsent } from './application-launch-consent.js'
import { readReceiptDates, saveReceiptJournal } from './receipt-journal.js'
import { OPERATION_CAPACITY, type RetainedOperation, sweepReceipts } from './receipt-retention.js'

type Caller = { principal: string; profile: string; workspace: string; activation: string }
type Review = {
  owner: string
  activation: string
  /** A registered workspace the caller picked at prepare; `activation` is that workspace's, not the launcher's. */
  workspace?: string
  expires: number
  plan: AgentPlan
  consentDigest?: string
  adoptionGeneration?: string
}
type Operation = RetainedOperation & {
  payload: string
  review: Review
  sessionId?: string
  code?: string
  /** The daemon's answered code for an unknown outcome; diagnosis only, never a state. */
  cause?: string
  /** The daemon's own diagnostic id for that answer; it finds the row in `diagnostics/errors.jsonl`. */
  diagnosticId?: string
  /** What a refusal names, e.g. the missing MCP connection ids of `MCP_UNAVAILABLE`. */
  subjects?: string[]
}
type State = { reviews: Record<string, Review>; operations: Record<string, Operation> }
export interface AgentLaunchBackend {
  /** Host caller context, never an agent's own UI row or package-management authority. */
  caller(workspace?: string): Promise<Caller>
  resolve(ref: string): Promise<AgentPlan>
  application?(): Promise<ApplicationState>
  /** Re-enters ordinary session/workspace authorization with strict Host admission. */
  open(plan: AgentPlan, sessionKey: string, workspace?: string): Promise<string>
  /**
   * The MCP connections the agent's own bundle requires that are not configured, enabled and trusted,
   * as its plugin status reads them. Empty, or a failed read, refuses nothing.
   */
  missingMcp?(plan: AgentPlan): Promise<readonly string[]>
}
const hash = (value: unknown) => createHash('sha256').update(jcs(value)).digest('hex')
const deny = (code = 'E_PACKAGE_PREVIEW_STALE'): never => {
  throw new Error(code)
}
const token = (value: unknown): string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)
    ? value
    : deny('INVALID_REQUEST')
const result = (op: Operation) => ({
  sessionId: op.sessionId,
  ...(op.review.plan.launch.prompt ? { draft: op.review.plan.launch.prompt } : {}),
})

/** Ordinary prepare/review/start branch. No installation, trust, enable or remove operations. */
export function createAgentLaunches(options: {
  directory: string
  backend: AgentLaunchBackend
  now?: () => number
}) {
  const { backend } = options
  const now = options.now ?? Date.now
  mkdirSync(options.directory, { recursive: true, mode: 0o700 })
  const file = join(options.directory, 'agent-operations.json')
  const read = (): State => {
    if (!existsSync(file)) return { reviews: {}, operations: {} }
    const body = readFileSync(file, 'utf8')
    if (Buffer.byteLength(body) > 16 * 1024 * 1024) deny('OVERLOADED')
    const value = JSON.parse(body) as State
    if (!value.reviews || !value.operations) deny('E_PACKAGE_INTEGRITY')
    readReceiptDates(file, value)
    return value
  }
  const save = (state: State) => saveReceiptJournal(file, state)
  const scope = ({ principal, profile, workspace }: Caller) => hash({ principal, profile, workspace })
  // A picked workspace is re-checked as registered and available on every use; none picked is the launcher's own.
  const target = (review: Review, caller: Caller) =>
    review.workspace ? backend.caller(review.workspace) : Promise.resolve(caller)
  const check = async (review: Review, caller: Caller, receipt = false) => {
    if (
      review.owner !== scope(caller) ||
      review.activation !== (await target(review, caller)).activation ||
      (!receipt && review.expires <= now())
    )
      deny()
    const current = await backend.resolve(review.plan.ref)
    if (current.digest !== review.plan.digest) deny()
    if (review.consentDigest && !receipt) {
      const state = await backend.application?.()
      if (
        !review.adoptionGeneration ||
        state?.selection?.adoptionGeneration !== review.adoptionGeneration ||
        state?.selection?.consentDigest !== review.consentDigest ||
        applicationLaunchConsent(state, current) !== 'covered'
      )
        deny()
    }
  }
  return {
    async call(request: Record<string, unknown>): Promise<unknown> {
      const fields: Record<string, string[]> = {
        resolve: ['agent'],
        prepare: ['agent', 'workspace'],
        start: ['launchTicket', 'operationId'],
        read: ['operationId'],
      }
      const action = typeof request.action === 'string' ? request.action : ''
      const keys = Object.hasOwn(fields, action) ? fields[action] : undefined
      if (
        !keys ||
        Object.keys(request).some((key) => key !== 'action' && !keys.includes(key)) ||
        keys.some((key) =>
          request[key] === undefined
            ? !(action === 'prepare' && key === 'workspace')
            : typeof request[key] !== 'string',
        ) ||
        (typeof request.workspace === 'string' && !isAbsolute(request.workspace))
      )
        deny('INVALID_REQUEST')
      // The atomic journal remains readable while start owns the write lock across backend.open.
      if (action === 'read') {
        const caller = await backend.caller()
        const signal = AbortSignal.timeout(1)
        let entered = false
        try {
          await withLock(
            options.directory,
            async () => {
              entered = true
              const state = read()
              if (sweepReceipts(state.operations, now())) await save(state)
            },
            { signal },
          )
        } catch (error) {
          if (
            entered ||
            !signal.aborted ||
            !(error instanceof PackageError) ||
            error.code !== 'E_PACKAGE_CANCELLED'
          )
            throw error
        }
        const owner = scope(caller)
        const op = read().operations[hash([owner, token(request.operationId)])]
        if (
          !op ||
          op.review.owner !== owner ||
          op.review.activation !== (await target(op.review, caller)).activation
        )
          return deny('CAPABILITY_DENIED')
        return {
          state: op.state,
          ...(op.code ? { code: op.code } : {}),
          ...(op.cause ? { cause: op.cause } : {}),
          ...(op.diagnosticId ? { diagnosticId: op.diagnosticId } : {}),
          ...(op.subjects ? { subjects: op.subjects } : {}),
          ...(op.sessionId ? result(op) : {}),
        }
      }
      return withLock(options.directory, async () => {
        const caller = await backend.caller()
        const owner = scope(caller)
        const state = read()
        if (action === 'resolve') return backend.resolve(parseAgentRef(request.agent))
        if (sweepReceipts(state.operations, now())) await save(state)
        if (action === 'prepare') {
          const plan = await backend.resolve(parseAgentRef(request.agent))
          const application = await backend.application?.()
          const consent = applicationLaunchConsent(application, plan)
          // Fails closed: an unregistered or unavailable workspace is refused, never replaced by the launcher's.
          const picked =
            typeof request.workspace === 'string' ? await backend.caller(request.workspace) : undefined
          // Caller activation may change while a container is being admitted.
          const review: Review = {
            owner,
            activation: (picked ?? caller).activation,
            ...(picked ? { workspace: picked.workspace } : {}),
            expires: now() + 300_000,
            plan,
            ...(consent === 'covered' && application?.selection?.adoptionGeneration
              ? {
                  consentDigest: application.selection.consentDigest,
                  adoptionGeneration: application.selection.adoptionGeneration,
                }
              : {}),
          }
          await check(review, await backend.caller())
          for (const [id, item] of Object.entries(state.reviews))
            if (item.expires <= now()) delete state.reviews[id]
          if (Object.keys(state.reviews).length >= 256) deny('OVERLOADED')
          const launchTicket = randomUUID()
          state.reviews[launchTicket] = review
          await save(state)
          return {
            launchTicket,
            presentation: plan,
            consent,
            ...(consent === 'changed' ? { changes: applicationLaunchChanges(application, plan) } : {}),
          }
        }
        const key = hash([owner, token(request.operationId)])
        let op = state.operations[key]
        const payload = hash(request)
        if (op) {
          if (op.payload !== payload) deny()
          await check(op.review, caller, true)
          if (op.state === 'completed') return result(op)
          if (op.state === 'running') {
            op.state = 'unknown'
            op.code = 'OUTCOME_UNKNOWN'
            op.terminalAt = now()
            await save(state)
          }
          return deny(op.code ?? 'OUTCOME_UNKNOWN')
        }
        const review = state.reviews[token(request.launchTicket)] ?? deny()
        await check(review, caller)
        if (Object.keys(state.operations).length >= OPERATION_CAPACITY) deny('OVERLOADED')
        op = { payload, review, state: 'running' }
        state.operations[key] = op
        await save(state)
        let stage: 'before' | 'opening' | 'opened' = 'before'
        try {
          await check(review, await backend.caller())
          // The public error names at most 16 ids; more would name none.
          const missing = (await backend.missingMcp?.(review.plan).catch(() => undefined)) ?? []
          if (missing.length)
            throw Object.assign(new Error('MCP_UNAVAILABLE'), {
              data: { code: 'MCP_UNAVAILABLE', subjects: missing.slice(0, 16) },
            })
          // Dispatch deadline: resolution, consent and MCP reads may have crossed the ticket's expiry.
          if (review.expires <= now()) deny()
          stage = 'opening'
          op.sessionId = await backend.open(review.plan, `agent:${key}`, review.workspace)
          stage = 'opened'
          await check(review, await backend.caller(), true)
          op.state = 'completed'
          op.terminalAt = now()
          await save(state)
          return result(op)
        } catch (error) {
          const value = error as {
            message?: unknown
            data?: { code?: unknown; diagnosticId?: unknown; subjects?: unknown }
          } | null
          const known = [
            'E_PACKAGE_PREVIEW_STALE',
            'E_PACKAGE_STATE',
            'E_PACKAGE_BLOCKED',
            'CAPABILITY_DENIED',
            'E_PRESET_UNRESOLVED',
            'E_PRESET_UNSUPPORTED',
            'E_MODEL_UNSUPPORTED',
            // Refused before `open`: an MCP connection the agent's bundle needs is not set up.
            'MCP_UNAVAILABLE',
          ]
          const answered = value?.data?.code
          // Only a refusal before `open` was dispatched proves nothing exists. After dispatch, even a coded
          // rejection can leave a session behind (the registry entry, ledger or ownership reservation, or a
          // tool-filter/activation refusal after `registry.open` returned), so it stays unknown. The daemon's
          // answered code is kept beside it for diagnosis.
          const code =
            [answered, value?.message].find(
              (code): code is string => typeof code === 'string' && known.includes(code),
            ) ?? (stage === 'before' ? 'E_LAUNCH_FAILED' : 'OUTCOME_UNKNOWN')
          if (
            code === 'OUTCOME_UNKNOWN' &&
            stage === 'opening' &&
            typeof answered === 'string' &&
            /^[A-Z][A-Z0-9_]{2,63}$/.test(answered) &&
            answered !== 'OUTCOME_UNKNOWN'
          )
            op.cause = answered
          const id = value?.data?.diagnosticId
          if (
            code === 'OUTCOME_UNKNOWN' &&
            typeof id === 'string' &&
            /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)
          )
            op.diagnosticId = id
          const subjects = publicErrorSubjects(value)
          if (code === 'MCP_UNAVAILABLE' && subjects.length) op.subjects = [...subjects]
          op.state = code === 'OUTCOME_UNKNOWN' ? 'unknown' : 'failed'
          op.code = code
          op.terminalAt = now()
          await save(state)
          return deny(code)
        }
      })
    },
  }
}
