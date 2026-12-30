import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { afterEach, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../system-prompt.mjs', import.meta.url))
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const PROMPT = 'You are an agent.\n\n- Harness: Agnes Harness 0.1.0.\n中文 "quoted" \\ text'
const wanted = sha256(`turn\n${PROMPT}`)
const temporary: string[] = []

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const header = (hash: string) =>
  JSON.stringify({
    schema: 'agnes-cli-event/v1',
    event: { type: 'request/header', data: { prompt_prefix_hash: hash } },
  })

type Options = { gzip?: boolean; plain?: string; present?: Record<string, string> }

/** A run's log, the request snapshots its home kept (or a plain prompt file), and the place for the result. */
async function run(
  logLines: string[],
  stored: unknown[],
  { gzip = false, plain, present = {} }: Options = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'agnes-system-prompt-'))
  temporary.push(root)
  const snapshots = join(root, 'model-requests', 'f'.repeat(64))
  await mkdir(snapshots, { recursive: true })
  for (const value of stored) {
    const text = JSON.stringify(value)
    await writeFile(join(snapshots, `${sha256(text)}.blob.json`), text)
  }
  await writeFile(join(snapshots, `${'0'.repeat(64)}.blob.json`), '"cut off')
  const source = plain === undefined ? join(root, 'model-requests') : join(root, 'prompt.txt')
  if (plain !== undefined) await writeFile(source, plain)
  const log = join(root, gzip ? 'stream.jsonl.gz' : 'stream.jsonl')
  const text = logLines.join('\n')
  await writeFile(log, gzip ? gzipSync(text) : text)
  const out = join(root, 'out')
  await mkdir(out)
  for (const [name, content] of Object.entries(present)) await writeFile(join(out, name), content)
  const result = await new Promise<{ code: number; stderr: string }>((done) => {
    execFile(process.execPath, [script, log, source, out], (error, _stdout, stderr) =>
      done({ code: typeof error?.code === 'number' ? error.code : 0, stderr }),
    )
  })
  const files = Object.fromEntries(
    await Promise.all(
      (await readdir(out)).map(async (name) => [name, await readFile(join(out, name), 'utf8')] as const),
    ),
  )
  return { ...result, files }
}

it('writes the text whose hash the log carries, byte for byte', async () => {
  const cut = '{"schema":"agnes-cli-event/v1","event":{"type":"assis'
  const got = await run(
    [header(wanted), header(wanted), cut],
    [PROMPT, 'another stored text', [{ name: 'read' }]],
  )
  expect(got).toMatchObject({ code: 0, files: { 'system-prompt.txt': PROMPT } })
  expect(Object.keys(got.files)).toHaveLength(1)
})

it('writes one file for each prompt a run used', async () => {
  const second = sha256('turn\nsecond')
  const got = await run([wanted, second].map(header), [PROMPT, 'second'])
  expect(got.code).toBe(0)
  expect(got.files).toEqual({
    [`system-prompt-${wanted}.txt`]: PROMPT,
    [`system-prompt-${second}.txt`]: 'second',
  })
})

it('reads a compressed log, and checks a published file in place of the snapshots', async () => {
  expect(await run([header(wanted)], [PROMPT], { gzip: true })).toMatchObject({ code: 0 })
  expect(await run([header(wanted)], [], { plain: PROMPT })).toMatchObject({ code: 0 })
  expect((await run([header(wanted)], [], { plain: `${PROMPT}\n` })).code).toBe(1)
})

it.each([
  ['the stored text differs by one character', [header(wanted)], [`${PROMPT}.`]],
  ['no snapshot was kept', [header(wanted)], []],
  ['the log has no hash', ['{"schema":"agnes-cli-event/v1","event":{"type":"turn/start"}}'], [PROMPT]],
  ['only some of the prompts are kept', [header(wanted), header(sha256('turn\nlost'))], [PROMPT]],
  ['the log is damaged in the middle', [header(wanted), '{not json}', header(wanted)], [PROMPT]],
  ['the log carries something that is no hash', [header('abc')], [PROMPT]],
])('fails and writes nothing when %s', async (_name, log, stored) => {
  const got = await run(log, stored)
  expect(got.code).toBe(1)
  expect(got.stderr).toMatch(/^(?:system prompt|log): .+\n$/)
  expect(got.files).toEqual({})
})

it('writes nothing when one of its files is already there', async () => {
  const second = sha256('turn\nsecond')
  const present = { [`system-prompt-${second}.txt`]: 'kept' }
  const got = await run([wanted, second].map(header), [PROMPT, 'second'], { present })
  expect(got).toMatchObject({ code: 1, stderr: expect.stringContaining('already there') })
  expect(got.files).toEqual(present)
})
