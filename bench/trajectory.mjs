// Puts what the harness told the model into the trajectory of a run, and checks that it is all there.
//
//   node bench/trajectory.mjs <log> <trajectory.json> <new file>   a copy with the harness's texts added
//   node bench/trajectory.mjs <log> <trajectory.json>              checks such a copy against the log
//   node bench/trajectory.mjs <log> --create <new file>            a trajectory made from the log alone
//
// The log is `agh -p --mode stream-json`, plain or .gz. A trajectory (ATIF) made by another adapter keeps
// its own steps and numbers; the texts go to `extra.agh`, and only when both files describe the same
// conversation. No command can recover a text the log does not have.
import { readFile, writeFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { events, parseEvidence } from './stream.mjs'

const [log, input, output] = process.argv.slice(2)
if (!log || !input || (input === '--create' && !output)) {
  console.error('usage: node bench/trajectory.mjs <log> (<trajectory.json> [new file] | --create <new file>)')
  process.exit(2)
}
const SCHEMA = 'ATIF-v1.8'
const run = await readRun(log)
if (!run.texts.length) throw new Error('Missing recorded harness context')

if (input === '--create') {
  const made = { ...trajectory(run), extra: { agh: run.audit } }
  await writeFile(output, `${JSON.stringify(made)}\n`, { flag: 'wx' })
} else {
  const atif = await readTrajectory(input)
  requireSameRun(atif, run)
  // Omitted optional fields and undefined are the same on disk.
  const matches = isDeepStrictEqual(atif.extra?.agh, parseEvidence(JSON.stringify(run.audit)))
  if (!output && !matches) throw new Error('Missing or incomplete extra.agh context in trajectory')
  if (output) {
    if (atif.extra?.agh !== undefined && !matches) throw new Error('Conflicting extra.agh context')
    const copy = { ...atif, extra: { ...atif.extra, agh: run.audit } }
    await writeFile(output, `${JSON.stringify(copy)}\n`, { flag: 'wx' })
  }
}
console.log(`${run.texts.length} harness texts, ${run.calls.length} tool calls`)
if (!run.opening) console.warn('The log has no session/start row: it does not name the preset or the build.')

/** The rows of the main conversation, as the audit record and as steps in the order they happened. */
async function readRun(path) {
  const run = { opening: undefined, prompts: [], calls: [], texts: [], steps: [], audit: undefined }
  const records = []
  const hashes = new Set()
  let previous = 0
  let at = {}
  // Texts that go out with a request hold until a row states others. Each row states the whole set, so
  // only what the set did not have before is told.
  const held = { 'x/core/request-text': [], 'request/sent': [] }
  for await (const { lane, type, data, seq, ts, trust, origin } of events(path, true)) {
    if (lane !== 'main') continue
    if (!Number.isSafeInteger(seq) || seq <= previous) throw new Error('Expected ordered primary events')
    previous = seq
    const step = (source, message, more) => run.steps.push({ timestamp: ts, source, message, ...more })
    const tell = (texts) => {
      for (const text of texts) {
        run.texts.push(text)
        step('user', text, { extra: { agh: { seq, type } } })
      }
    }
    if (type === 'user/message' && origin === 'principal') {
      const text = promptText(data.content)
      run.prompts.push(text)
      step('user', text)
    }
    if (type === 'tool/call') {
      run.calls.push({ id: data.toolUseId, name: data.name, args: data.args })
      const call = { tool_call_id: data.toolUseId, function_name: data.name, arguments: data.args }
      const answered = lastReply(run)
      if (answered) {
        answered.tool_calls ??= []
        answered.tool_calls.push(call)
      }
    }
    if (type === 'tool/result') {
      const owner = run.steps.findLast((one) =>
        one.tool_calls?.some((c) => c.tool_call_id === data.toolUseId),
      )
      const result = { source_call_id: data.toolUseId, content: shownText(data.content) }
      if (owner) {
        owner.observation ??= { results: [] }
        owner.observation.results.push(result)
      }
    }
    if (type === 'assistant/message' && origin === 'model') {
      const thinking = data.content.filter((part) => part.type === 'thinking').map((part) => part.text ?? '')
      step('agent', shownText(data.content), {
        ...(run.model ? { model_name: run.model } : {}),
        ...(thinking.length ? { reasoning_content: thinking.join('\n') } : {}),
      })
    }
    if (origin !== 'system' || trust !== 'trusted') continue
    if (type === 'session/start') run.opening = data
    if (type === 'step/start') at = { turn: data.turn, step: data.step }
    if (type === 'request/header') hashes.add(data.prompt_prefix_hash)
    if (type === 'cost/ledger' && data.tokens) {
      const answered = data.purpose === 'inference' ? lastReply(run) : undefined
      if (answered && !answered.metrics) answered.metrics = metrics(data.tokens)
      // A summary, or a reply that was cut: nothing of it is in the conversation, but it was paid for.
      else
        step('agent', '', {
          metrics: metrics(data.tokens),
          extra: { agh: { seq, type, purpose: data.purpose } },
        })
    }
    const record = { seq, type, ...at }
    if (type === 'user/message') {
      const texts = data.content.filter((part) => part.type === 'text').map((part) => part.text)
      for (const text of texts) records.push({ ...record, text })
      tell(texts)
    }
    if (type === 'x/core/request-text') {
      records.push({ ...record, texts: data.texts })
      tell(data.texts.filter((text) => !held[type].includes(text)))
      held[type] = data.texts
    }
    // A summary is asked for in a request of its own, so its texts hold for no other.
    if (type === 'x/core/summary-request-text') {
      records.push({ ...record, effectId: data.effectId, texts: data.texts })
      tell(data.texts)
    }
    if (type === 'request/sent') {
      run.model ??= data.model?.id
      const texts = data.wireText ?? []
      if (!isDeepStrictEqual(texts, held[type])) {
        records.push({ ...record, texts })
        tell(texts.filter((text) => !held[type].includes(text)))
      }
      held[type] = texts
    }
    if (type === 'x/core/request-thinking')
      records.push({ ...record, slot: data.slot, thinking: data.thinking, preset: data.preset })
  }
  const { preset, agnesVersion, commit, platform } = run.opening ?? {}
  run.audit = {
    preset: preset ?? null,
    version: agnesVersion ?? null,
    commit: commit ?? null,
    platform: platform ?? null,
    promptHashes: [...hashes],
    events: records,
  }
  return run
}

/** The last step that is a reply in the conversation. */
function lastReply(run) {
  return run.steps.findLast((one) => one.source === 'agent' && !one.extra)
}

function metrics({ input = 0, output = 0, cacheRead = 0, cacheWrite = 0, reasoning = 0 }) {
  return {
    prompt_tokens: input + cacheRead + cacheWrite,
    completion_tokens: output,
    cached_tokens: cacheRead,
    extra: { reasoning_tokens: reasoning, cache_write_tokens: cacheWrite },
  }
}

function trajectory({ opening, model, steps }) {
  const total = (key) => steps.reduce((sum, step) => sum + (step.metrics?.[key] ?? 0), 0)
  return {
    schema_version: SCHEMA,
    session_id: opening?.key ?? 'unknown',
    agent: {
      name: 'agh',
      version: opening?.agnesVersion ?? 'unknown',
      ...(model ? { model_name: model } : {}),
    },
    steps: steps.map((step, index) => ({ step_id: index + 1, ...step })),
    notes: 'User steps with extra.agh are messages of the harness, not of the person who gave the task.',
    final_metrics: {
      total_prompt_tokens: total('prompt_tokens'),
      total_completion_tokens: total('completion_tokens'),
      total_cached_tokens: total('cached_tokens'),
      total_steps: steps.length,
    },
  }
}

/** Content as the model reads it; a part that is no text is named where it stood. */
function shownText(content) {
  return content
    .filter((part) => part.type !== 'thinking')
    .map((part) => {
      if (part.type === 'text') return part.text
      return part.type === 'resource_link' ? `[resource ${part.uri}]` : `[${part.type}]`
    })
    .join('')
}

/** Never drops a part that is not text to force a match. */
function promptText(message) {
  if (typeof message === 'string') return message.trim()
  if (
    !Array.isArray(message) ||
    !message.length ||
    !message.every((part) => part?.type === 'text' && typeof part.text === 'string')
  )
    throw new Error('Cannot match this prompt without complete text evidence')
  return message
    .map((part) => part.text)
    .join('')
    .trim()
}

async function readTrajectory(path) {
  let atif
  try {
    atif = parseEvidence(await readFile(path, 'utf8'))
  } catch {
    throw new Error('Unreadable trajectory')
  }
  if (atif?.schema_version !== SCHEMA || !Array.isArray(atif.steps))
    throw new Error(`Expected an ${SCHEMA} trajectory`)
  return atif
}

function requireSameRun(atif, { opening, prompts, calls }) {
  const owned = atif.steps.filter((step) => step.source === 'user' && step.extra?.agh === undefined)
  const actual = atif.steps.flatMap((step) =>
    (step.tool_calls ?? []).map((c) => ({ id: c.tool_call_id, name: c.function_name, args: c.arguments })),
  )
  const bound = calls.length
    ? calls.every((c) => typeof c.id === 'string' && c.id.length > 0)
    : typeof opening?.key === 'string' && opening.key === atif.session_id
  const same = isDeepStrictEqual(
    owned.map((step) => promptText(step.message)),
    prompts,
  )
  if (!bound || !prompts.length || !same || !isDeepStrictEqual(actual, calls))
    throw new Error('The prompt, tool records or session do not match this trajectory')
}
