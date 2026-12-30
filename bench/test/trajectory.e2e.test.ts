import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, expect, it } from 'vitest'

const cli = fileURLToPath(new URL('../trajectory.mjs', import.meta.url))
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
})

const call = { tool_call_id: 't-1', function_name: 'read', arguments: { path: 'input.txt' } }
const source = {
  schema_version: 'ATIF-v1.8',
  session_id: 'adapter-run',
  agent: { name: 'runner', version: '1' },
  steps: [
    { step_id: 1, source: 'user', message: 'Inspect the input.' },
    { step_id: 2, source: 'agent', message: '[turn time] quoted', tool_calls: [call] },
  ],
  final_metrics: { total_steps: 2, total_prompt_tokens: 20 },
  extra: { keep: true },
}
const content = (text: string) => [{ type: 'text', text }]
const HASH = 'e'.repeat(64)
const LABEL = '[untrusted tool image; source_tool=read]'

type Row = [type: string, data: object, origin?: string, lane?: string]
const sent = { model: { route: 'r', id: 'm-1' }, wireText: ['Attached image(s) from tool result:'] }
const tokens = { input: 10, output: 4, cacheRead: 6, cacheWrite: 0, reasoning: 3 }
const rows: Row[] = [
  [
    'session/start',
    {
      key: 'session',
      preset: 'minimal',
      agnesVersion: '1.2.3',
      commit: 'a'.repeat(40),
      platform: { os: 'linux', arch: 'x64' },
      permission: 'full-access',
    },
  ],
  ['user/message', { kind: 'prompt', content: content('Inspect the input.') }, 'principal'],
  ['step/start', { turn: 1, step: 1 }],
  ['user/message', { kind: 'runtime_context', content: content('fixed guidance') }],
  ['user/message', { kind: 'runtime_context', content: content('[turn time] 30 seconds') }],
  ['request/header', { prompt_prefix_hash: HASH }],
  ['x/core/request-text', { texts: [LABEL, 'Finish now.'] }],
  ['request/sent', sent],
  [
    'assistant/message',
    {
      content: [
        { type: 'thinking', text: 'hm' },
        { type: 'text', text: '[turn time] quoted' },
      ],
    },
    'model',
  ],
  ['tool/call', { toolUseId: call.tool_call_id, name: call.function_name, args: call.arguments }, 'model'],
  ['cost/ledger', { purpose: 'inference', tokens }],
  [
    'tool/result',
    {
      toolUseId: call.tool_call_id,
      content: [...content('private fixture output'), { type: 'resource_link', uri: 'artifact://1' }],
    },
    'tool',
  ],
  ['step/start', { turn: 1, step: 2 }],
  ['request/header', { prompt_prefix_hash: HASH }],
  // The texts are stated once and hold until another row changes them.
  ['request/sent', sent],
  ['assistant/message', { content: content('Read it.') }, 'model'],
  ['cost/ledger', { purpose: 'inference', tokens }],
  ['user/message', { kind: 'runtime_context', content: content('of another agent') }, 'system', 'child'],
  ['x/core/request-text', { texts: [] }],
]

async function fixture(log: Row[] = rows) {
  const root = await mkdtemp(join(tmpdir(), 'agh-audit-'))
  roots.push(root)
  const stream = join(root, 'stream.jsonl')
  const original = join(root, 'original.json')
  const target = join(root, 'checked.json')
  await writeFile(
    stream,
    log
      .map(([type, data, origin = 'system', lane = 'main'], i) =>
        JSON.stringify({
          schema: 'agnes-cli-event/v1',
          event: {
            lane,
            type,
            seq: i + 1,
            ts: `2026-01-01T00:00:${10 + i}.000Z`,
            trust: 'trusted',
            origin,
            data,
          },
        }),
      )
      .join('\n'),
  )
  await writeFile(original, JSON.stringify(source))
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, stream, ...args])
  const read = async (path: string) => JSON.parse(await readFile(path, 'utf8'))
  return { run, original, target, read }
}

const HARNESS = [
  'fixed guidance',
  '[turn time] 30 seconds',
  LABEL,
  'Finish now.',
  'Attached image(s) from tool result:',
]

it('finds what the harness sent missing, and adds it to a copy that keeps every step and total', async () => {
  const { run, original, target, read } = await fixture()
  await expect(run(original)).rejects.toThrow(/missing|incomplete/i)
  await run(original, target)
  await run(target)
  const copy = await read(target)
  expect(copy.steps).toEqual(source.steps)
  expect(copy.final_metrics).toEqual(source.final_metrics)
  expect(copy.extra.keep).toBe(true)
  expect(copy.extra.agh).toMatchObject({
    preset: 'minimal',
    version: '1.2.3',
    commit: 'a'.repeat(40),
    platform: { os: 'linux', arch: 'x64' },
    promptHashes: [HASH],
  })
  const events = copy.extra.agh.events as { type: string; text?: string; texts?: string[] }[]
  expect(events.flatMap((event) => event.texts ?? [event.text])).toEqual([...HARNESS])
  expect(events.at(-1)).toMatchObject({ type: 'x/core/request-text', texts: [] })
  expect(JSON.stringify(copy.extra.agh)).not.toMatch(/private fixture output|of another agent/)
  expect(await read(original)).toEqual(source)
  await expect(run(original, target)).rejects.toThrow()
})

it('does not attach another run, or accept a changed or shortened record', async () => {
  const { run, original, target, read } = await fixture()
  await run(original, target)
  const copy = await read(target)
  copy.extra.agh.events.pop()
  await writeFile(target, JSON.stringify(copy))
  await expect(run(target)).rejects.toThrow(/missing|incomplete/i)
  await writeFile(original, JSON.stringify(source).replace('t-1', 't-2'))
  await expect(run(original, `${target}new`)).rejects.toThrow(/match/i)
  await expect(readFile(`${target}new`)).rejects.toThrow()
})

it('keeps numbers JavaScript cannot hold', async () => {
  const { run, original, target } = await fixture()
  const [ns, ratio] = ['1798112345678901234', '0.123456789012345678901']
  const text = JSON.stringify(source).replace('"keep":true', `"keep":true,"ns":${ns},"ratio":${ratio}`)
  await writeFile(original, text)
  await run(original, target)
  await run(target)
  const annotated = await readFile(target, 'utf8')
  expect(annotated).toContain(`"ns":${ns}`)
  expect(annotated).toContain(`"ratio":${ratio}`)
})

it('matches a prompt given in text parts and refuses other media or other text', async () => {
  const { run, original, target, read } = await fixture()
  const parts = [...content('Inspect '), ...content('the input.')]
  const document = (message: unknown) =>
    JSON.stringify({ ...source, steps: [{ ...source.steps[0], message }, ...source.steps.slice(1)] })
  await writeFile(original, document(parts))
  await run(original, target)
  await run(target)
  expect((await read(target)).steps[0].message).toEqual(parts)
  for (const message of [
    content('Different input.'),
    [...parts, { type: 'image', source: { media_type: 'image/png', path: 'x.png' } }],
  ]) {
    await writeFile(original, document(message))
    await expect(run(original, `${target}bad`)).rejects.toThrow(/match/i)
  }
})

it('makes a trajectory from the log alone, with every message of the harness in its place', async () => {
  const { run, target, read } = await fixture()
  await run('--create', target)
  await run(target)
  const made = await read(target)
  expect(made).toMatchObject({
    schema_version: 'ATIF-v1.8',
    session_id: 'session',
    agent: { name: 'agh', version: '1.2.3', model_name: 'm-1' },
    final_metrics: {
      total_prompt_tokens: 32,
      total_completion_tokens: 8,
      total_cached_tokens: 12,
      total_steps: 8,
    },
  })
  expect(made.steps.map((step: { step_id: number }) => step.step_id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  expect(made.steps.map((step: { source: string; message: string }) => [step.source, step.message])).toEqual([
    ['user', 'Inspect the input.'],
    ...HARNESS.map((text) => ['user', text]),
    ['agent', '[turn time] quoted'],
    ['agent', 'Read it.'],
  ])
  const answered = made.steps[6]
  expect(answered).toMatchObject({
    reasoning_content: 'hm',
    model_name: 'm-1',
    tool_calls: [call],
    observation: {
      results: [{ source_call_id: 't-1', content: 'private fixture output[resource artifact://1]' }],
    },
    metrics: { prompt_tokens: 16, completion_tokens: 4, cached_tokens: 6 },
  })
  // Only the owner's own message is unmarked; the rest says it came from the harness.
  expect(made.steps.map((step: { extra?: { agh?: unknown } }) => step.extra?.agh !== undefined)).toEqual([
    false,
    true,
    true,
    true,
    true,
    true,
    false,
    false,
  ])
  await expect(run('--create', target)).rejects.toThrow()
})

it('tells what each summary request asked for, and leaves the texts of the conversation alone', async () => {
  const asked = (id: string): Row => ['x/core/summary-request-text', { effectId: id, texts: ['Summarize.'] }]
  const held: Row = ['x/core/request-text', { texts: ['a'] }]
  const { run, target, read } = await fixture([...rows.slice(0, 6), held, asked('e-1'), asked('e-2'), held])
  await run('--create', target)
  await run(target)
  const { steps, extra } = await read(target)
  const told = steps.filter((step: { extra?: { agh?: { type: string } } }) =>
    step.extra?.agh?.type.endsWith('request-text'),
  )
  expect(told.map((step: { message: string }) => step.message)).toEqual(['a', 'Summarize.', 'Summarize.'])
  const events = extra.agh.events as { type: string; effectId?: string }[]
  expect(events.flatMap((event) => event.effectId ?? [])).toEqual(['e-1', 'e-2'])
})

// Harbor takes the cost of an attempt from these numbers, so a request without a step of its own counts too.
it('counts what a summary and a reply that was cut cost', async () => {
  const cost = (purpose: string, input: number): Row => [
    'cost/ledger',
    { purpose, tokens: { input, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 } },
  ]
  const plain = await fixture()
  await plain.run('--create', plain.target)
  const before = (await plain.read(plain.target)).final_metrics
  const { run, target, read } = await fixture([...rows, cost('inference', 1000), cost('compaction', 100)])
  await run('--create', target)
  await run(target)
  const { steps, final_metrics } = await read(target)
  expect(final_metrics.total_prompt_tokens).toBe(before.total_prompt_tokens + 1100)
  expect(final_metrics.total_completion_tokens).toBe(before.total_completion_tokens + 2)
  const sum = steps.reduce(
    (total: number, step: { metrics?: { prompt_tokens: number } }) =>
      total + (step.metrics?.prompt_tokens ?? 0),
    0,
  )
  expect(sum).toBe(final_metrics.total_prompt_tokens)
})

it('tells a text again only when it comes back after it was gone', async () => {
  const texts = (...values: string[]): Row => ['x/core/request-text', { texts: values }]
  const states = [texts('a', 'b'), texts('a', 'b', 'c'), texts('b'), texts('a', 'b')]
  const { run, target, read } = await fixture([...rows.slice(0, 6), ...states])
  await run('--create', target)
  await run(target)
  const made = await read(target)
  const told = made.steps.filter((step: { extra?: { agh?: { type: string } } }) =>
    step.extra?.agh?.type.endsWith('request-text'),
  )
  expect(told.map((step: { message: string }) => step.message)).toEqual(['a', 'b', 'c', 'a'])
  // The record keeps each state whole.
  const events = made.extra.agh.events as { texts?: string[] }[]
  expect(events.flatMap((event) => (event.texts ? [event.texts] : []))).toEqual([
    ['a', 'b'],
    ['a', 'b', 'c'],
    ['b'],
    ['a', 'b'],
  ])
})
