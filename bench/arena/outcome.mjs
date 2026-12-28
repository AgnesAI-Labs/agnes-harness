// Prints how an attempt ended: node outcome.mjs <log> <exit status> <time limit given, or ''> \
//   <audit folder> <second the run began> <how often the key was taken out>
//
// Ends with 0 when the turn ran its course, whatever came of it: what it left is what gets graded. Ends
// with 75 when the endpoint failed, and with the status of AGH when something else did.
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { events } from '../stream.mjs'

const [log, status, limit, audit, began, removed] = process.argv.slice(2)
/** Ways a turn ends that are the model's doing. Its time limit is one more. */
const RESULTS = ['blocked', 'max_steps', 'budget']
const ENDPOINT = ['TRANSPORT', 'RATE_LIMIT', 'QUOTA', 'AUTH', 'TIMEOUT', 'NO_MODEL']
const outcome = {
  exitCode: Number(status),
  reason: null,
  error: null,
  // 'endpoint' when the turn could not go on without an answer it did not get.
  fault: null,
  timeLimitSeconds: limit ? Number(limit) : null,
  startedAt: null,
  endedAt: null,
  preset: null,
  version: null,
  commit: null,
  replies: 0,
  // How long the last request had been waiting when the turn ended.
  unansweredSeconds: 0,
  refusedCalls: 0,
  interceptorLoaded: false,
  // Null when the evidence could not be searched for the key.
  keyRemoved: /^\d+$/.test(removed ?? '') ? Number(removed) : null,
}
let asked
try {
  for await (const { type, data, ts, lane, origin } of events(log, true)) {
    if (lane !== 'main') continue
    outcome.startedAt ??= ts
    outcome.endedAt = ts
    if (type === 'session/start') {
      outcome.preset = data.preset ?? null
      outcome.version = data.agnesVersion ?? null
      outcome.commit = data.commit ?? null
    }
    // A request that is sent again is still the same question.
    if (type === 'request/sent') asked ??= ts
    if (type === 'assistant/output') asked = undefined
    if (type === 'assistant/message' && origin === 'model') {
      asked = undefined
      outcome.replies++
    }
    if (type === 'turn/end') {
      outcome.reason = data.reason
      outcome.error = data.error ?? null
    }
    if (type === 'x/core/hook-denial') outcome.refusedCalls++
  }
} catch (error) {
  outcome.logFault = error.message
}
try {
  const loaded = new Set()
  for (const name of await readdir(audit)) {
    if (!name.endsWith('.jsonl')) continue
    for (const line of (await readFile(join(audit, name), 'utf8')).split('\n'))
      if (line.includes('"extension.loaded"') && line.includes('"independent-work"')) {
        const { at, detail } = JSON.parse(line)
        // The process that registered the model may have loaded them too; this is about the run.
        if (Date.parse(at) >= Number(began) * 1000) loaded.add(detail.id)
      }
  }
  outcome.interceptorLoaded = loaded.size === 2
} catch {
  // Without the audit it stays unproven.
}
if (asked) outcome.unansweredSeconds = Math.round((Date.parse(outcome.endedAt) - Date.parse(asked)) / 1000)
const expired = outcome.exitCode === 124 && outcome.timeLimitSeconds !== null
if (expired ? !outcome.replies : outcome.reason === 'error' && ENDPOINT.includes(outcome.error?.code))
  outcome.fault = 'endpoint'
console.log(JSON.stringify(outcome, null, 2))
const finished = expired || RESULTS.includes(outcome.reason) || outcome.exitCode === 0
process.exitCode = outcome.fault ? 75 : finished ? 0 : outcome.exitCode
