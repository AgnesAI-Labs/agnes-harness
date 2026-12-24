// Preserve the original ATIF steps and accounting. Only attach recorded runtime
// context when both sources describe the same primary conversation.
import { readFile, writeFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { events } from './stream.mjs'

const [log, input, output] = process.argv.slice(2)
if (!log || !input) {
  console.error('usage: node bench/trajectory.mjs <log> <trajectory.json> [new-file.json]')
  process.exit(2)
}

let atif
try {
  atif = JSON.parse(await readFile(input, 'utf8'))
} catch {
  throw new Error('Unreadable trajectory')
}
if (atif?.schema_version !== 'ATIF-v1.8' || !Array.isArray(atif.steps))
  throw new Error('Expected an ATIF-v1.8 trajectory')

const contexts = []
const calls = []
const prompts = []
const prefixes = new Set()
const textRows = new Set([
  'x/core/turn-time',
  'x/core/summary-bridge',
  'x/core/tool-image-label',
  'x/core/closing-request',
])
let opening
let step
let turn
let previous = 0
for await (const { lane, type, data, seq, trust, origin } of events(log)) {
  if (lane !== 'main') continue
  if (!Number.isSafeInteger(seq) || seq <= previous) throw new Error('Expected ordered primary events')
  previous = seq
  if (type === 'tool/call') calls.push({ id: data.toolUseId, name: data.name, args: data.args })
  if (type === 'user/message' && origin === 'principal')
    prompts.push(
      data.content
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('\n')
        .trim(),
    )
  if (origin !== 'system' || trust !== 'trusted') continue
  if (type === 'session/start') opening = data
  if (type === 'step/start') {
    step = data.step
    turn = data.turn
  }
  if (type === 'request/header') prefixes.add(data.prompt_prefix_hash)
  const record = { seq, type, turn, step }
  if (type === 'user/message' && data.kind === 'runtime_context') {
    for (const part of data.content) if (part.type === 'text') contexts.push({ ...record, text: part.text })
  }
  if (textRows.has(type) && typeof data.text === 'string') contexts.push({ ...record, text: data.text })
  if (type === 'request/sent') for (const text of data.wireText ?? []) contexts.push({ ...record, text })
  if (type === 'x/core/request-thinking')
    contexts.push({ ...record, slot: data.slot, thinking: data.thinking, preset: data.preset })
}

const owners = atif.steps
  .filter((s) => s.source === 'user')
  .map((s) => (typeof s.message === 'string' ? s.message.trim() : null))
const actual = atif.steps.flatMap((s) =>
  (s.tool_calls ?? []).map((c) => ({ id: c.tool_call_id, name: c.function_name, args: c.arguments })),
)
const bound = calls.length
  ? calls.every((c) => typeof c.id === 'string' && c.id.length > 0)
  : typeof opening?.key === 'string' && opening.key === atif.session_id
if (!bound || !prompts.length || !isDeepStrictEqual(owners, prompts) || !isDeepStrictEqual(actual, calls))
  throw new Error('The prompt, tool records or session do not match this trajectory')
if (!contexts.length) throw new Error('Missing recorded harness context')
const audit = {
  preset: opening?.preset ?? null,
  commit: opening?.commit ?? null,
  platform: opening?.platform ?? null,
  promptHashes: [...prefixes],
  events: contexts,
}
// Omitted optional fields and undefined are equivalent on disk.
const matches = isDeepStrictEqual(atif.extra?.agh, JSON.parse(JSON.stringify(audit)))
if (!output && !matches) throw new Error('Missing or incomplete extra.agh context in trajectory')
if (output) {
  if (atif.extra?.agh !== undefined && !matches) throw new Error('Conflicting extra.agh context')
  const copy = { ...atif, extra: { ...atif.extra, agh: audit } }
  await writeFile(output, JSON.stringify(copy) + '\n', { mode: 0o600, flag: 'wx' })
}
console.log(`${contexts.length} context entries, ${calls.length} matching tool calls`)
if (!opening) console.warn('Legacy stream without session/start. Missing metadata cannot be recovered.')
