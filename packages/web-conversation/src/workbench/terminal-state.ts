import type { SessionJob } from '@agnes/protocol'
import { isVisibleTerminalJob } from './tab-counts.js'

export type TerminalState = {
  jobs: ReadonlyMap<string, SessionJob>
  job: SessionJob | undefined
  ids: string[]
  restored: boolean
}

function sameFields(previous: SessionJob, row: SessionJob, detail?: SessionJob) {
  return (Object.keys(row) as (keyof SessionJob)[]).every((key) =>
    Object.is(previous[key], detail && Object.hasOwn(detail, key) ? detail[key] : row[key]),
  )
}

function mergeJob(previous: SessionJob | undefined, row: SessionJob, detail?: SessionJob): SessionJob {
  if (previous && sameFields(previous, row, detail) && (!detail || sameFields(previous, detail)))
    return previous
  return { ...previous, ...row, ...detail }
}

function canKeepHistory(row: SessionJob) {
  return row.owner === 'agent' && row.status !== 'running'
}

export function attachedTerminalHistory(state: TerminalState, id: string, removed: ReadonlySet<string>) {
  const row = state.jobs.get(id)
  return row && canKeepHistory(row) && !removed.has(id) && state.ids.includes(id) ? row : undefined
}

type ReadContext = {
  initial: string[] | undefined
  active: string
  wanted: string
  follow: string
  removed: ReadonlySet<string>
}

function readAttachments(known: string[], rows: ReadonlyMap<string, SessionJob>, context: ReadContext) {
  const { initial, active, wanted, follow, removed } = context
  const ids = initial
    ? [...initial]
    : known.filter((id) => {
        const row = rows.get(id)
        return id === active || row?.owner !== 'agent' || row.kind !== 'shell' || row.status === 'running'
      })
  const attached = new Set(ids)
  if (!initial) {
    for (const row of rows.values()) {
      if (!attached.has(row.id) && !removed.has(row.id) && (isVisibleTerminalJob(row) || row.id === wanted)) {
        ids.push(row.id)
        attached.add(row.id)
      }
    }
  }
  if (follow && !attached.has(follow)) {
    ids.push(follow)
    attached.add(follow)
  }
  return { ids, attached }
}

function sameJobs(previous: ReadonlyMap<string, SessionJob>, jobs: ReadonlyMap<string, SessionJob>) {
  if (previous.size !== jobs.size) return false
  const ordered = previous.values()
  for (const row of jobs.values()) if (ordered.next().value !== row) return false
  return true
}

export function mergeTerminalRead(
  previous: TerminalState,
  rows: ReadonlyMap<string, SessionJob>,
  detail: SessionJob | undefined,
  context: ReadContext,
): TerminalState {
  const { ids: nextIds, attached } = readAttachments(previous.ids, rows, context)
  const previousDetail = previous.job
  const jobs = new Map<string, SessionJob>()
  for (const [id, row] of rows) {
    if (context.removed.has(id)) continue
    const known = previousDetail?.id === id ? previousDetail : previous.jobs.get(id)
    jobs.set(id, mergeJob(known, row, detail?.id === id ? detail : undefined))
  }
  const job =
    detail && !context.removed.has(detail.id)
      ? (jobs.get(detail.id) ??
        mergeJob(previousDetail?.id === detail.id ? previousDetail : previous.jobs.get(detail.id), detail))
      : undefined
  if (job && attached.has(job.id) && !jobs.has(job.id)) jobs.set(job.id, job)
  for (const [id, row] of previous.jobs) {
    // Once the backend evicts a job, only a still-followed completed Agent tab keeps its output.
    if (attached.has(id) && !context.removed.has(id) && !jobs.has(id) && canKeepHistory(row))
      jobs.set(id, row)
  }
  const ids =
    previous.ids.length === nextIds.length && previous.ids.every((id, index) => id === nextIds[index])
      ? previous.ids
      : nextIds
  const unchanged = sameJobs(previous.jobs, jobs)
  if (previous.restored && unchanged && previous.job === job && previous.ids === ids) return previous
  return { jobs: unchanged ? previous.jobs : jobs, job, ids, restored: true }
}

export function recordTerminalReceipt(previous: TerminalState, receipt: SessionJob): TerminalState {
  const known = previous.job?.id === receipt.id ? previous.job : previous.jobs.get(receipt.id)
  const job = mergeJob(known, receipt)
  if (previous.job === job && previous.jobs.get(job.id) === job) return previous
  return { ...previous, jobs: new Map(previous.jobs).set(job.id, job), job }
}
