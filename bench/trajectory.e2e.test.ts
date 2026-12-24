import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, it } from 'vitest'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((p) => rm(p, { force: true, recursive: true })))
})

const cli = resolve('bench/trajectory.mjs')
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
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'agh-audit-'))
  roots.push(root)
  const log = join(root, 'stream.jsonl')
  const original = join(root, 'original.json')
  const target = join(root, 'checked.json')
  const rows = [
    ['session/start', { key: 'session', commit: 'a'.repeat(40), preset: 'minimal-code' }],
    ['user/message', { kind: 'prompt', content: content(source.steps[0]?.message ?? '') }, 'principal'],
    ['step/start', { turn: 1, step: 1 }],
    ['user/message', { kind: 'runtime_context', content: content('fixed guidance') }],
    ['x/core/turn-time', { text: '[turn time] 30 seconds' }],
    ['request/sent', { wireText: ['image caption'] }],
    ['assistant/message', { content: content('[turn time] quoted') }, 'model'],
    ['tool/call', { toolUseId: call.tool_call_id, name: call.function_name, args: call.arguments }, 'model'],
    ['tool/result', { content: content('private fixture output') }, 'tool'],
  ]
  await writeFile(
    log,
    rows
      .map(([type, data, origin], i) =>
        JSON.stringify({
          schema: 'agnes-cli-event/v1',
          event: { lane: 'main', type, seq: i + 1, trust: 'trusted', origin: origin ?? 'system', data },
        }),
      )
      .join('\n'),
  )
  await writeFile(original, JSON.stringify(source))
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, log, ...args])
  return { run, original, target, log }
}
it('detects missing context and preserves the steps and totals of a separate ATIF copy', async () => {
  const { run, original, target } = await fixture()
  await expect(run(original)).rejects.toThrow(/missing|incomplete/i)
  await run(original, target)
  await run(target)
  const copy = JSON.parse(await readFile(target, 'utf8'))
  expect(copy.steps).toEqual(source.steps)
  expect(copy.final_metrics).toEqual(source.final_metrics)
  expect(copy.extra.keep).toBe(true)
  expect(copy.extra.agh.events.map((e: { text: string }) => e.text)).toEqual([
    'fixed guidance',
    '[turn time] 30 seconds',
    'image caption',
  ])
  expect(JSON.stringify(copy.extra.agh)).not.toContain('private fixture output')
  expect(JSON.parse(await readFile(original, 'utf8'))).toEqual(source)
  await expect(run(original, target)).rejects.toThrow()
})
it('does not attach a different run or accept a modified context', async () => {
  const { run, original, target } = await fixture()
  await run(original, target)
  const copy = JSON.parse(await readFile(target, 'utf8'))
  copy.extra.agh.events.pop()
  await writeFile(target, JSON.stringify(copy))
  await expect(run(target)).rejects.toThrow(/missing|incomplete/i)
  await writeFile(original, JSON.stringify(source).replace('t-1', 't-2'))
  await expect(run(original, target + 'new')).rejects.toThrow(/match/i)
  await expect(readFile(target + 'new')).rejects.toThrow()
})

it('preserves numeric literals beyond JavaScript precision when annotating and verifying', async () => {
  const { run, original, target } = await fixture()
  const ns = '1798112345678901234'
  const ratio = '0.123456789012345678901'
  const text = JSON.stringify(source).replace('"keep":true', `"keep":true,"ns":${ns},"ratio":${ratio}`)
  await writeFile(original, text)
  await run(original, target)
  await run(target)
  const annotated = await readFile(target, 'utf8')
  expect(annotated).toContain(`"ns":${ns}`)
  expect(annotated).toContain(`"ratio":${ratio}`)
})

it('matches ATIF text parts and rejects unsupported media or different text', async () => {
  const { run, original, target } = await fixture()
  const parts = [...content('Inspect '), ...content('the input.')]
  const document = (message: unknown) =>
    JSON.stringify({ ...source, steps: [{ ...source.steps[0], message }, ...source.steps.slice(1)] })
  await writeFile(original, document(parts))
  await run(original, target)
  await run(target)
  expect(JSON.parse(await readFile(target, 'utf8')).steps[0].message).toEqual(parts)
  for (const message of [
    content('Different input.'),
    [...parts, { type: 'image', source: { media_type: 'image/png', path: 'x.png' } }],
  ]) {
    await writeFile(original, document(message))
    await expect(run(original, target + 'bad')).rejects.toThrow(/match/i)
  }
})
