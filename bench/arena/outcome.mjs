// Prints how an attempt ended: node outcome.mjs <log> <exit status> <time limit given, or ''> \
//   <audit folder> <second the run began>
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { events } from '../stream.mjs'

const [log, status, limit, audit, began] = process.argv.slice(2)
const outcome = {
  exitCode: Number(status),
  reason: null,
  timeLimitSeconds: limit ? Number(limit) : null,
  startedAt: null,
  endedAt: null,
  preset: null,
  version: null,
  commit: null,
  refusedCalls: 0,
  interceptorLoaded: false,
}
try {
  for await (const { type, data, ts, lane } of events(log, true)) {
    if (lane !== 'main') continue
    outcome.startedAt ??= ts
    outcome.endedAt = ts
    if (type === 'session/start') {
      outcome.preset = data.preset ?? null
      outcome.version = data.agnesVersion ?? null
      outcome.commit = data.commit ?? null
    }
    if (type === 'turn/end') outcome.reason = data.reason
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
console.log(JSON.stringify(outcome, null, 2))
