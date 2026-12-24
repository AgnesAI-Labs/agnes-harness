import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, expect, it } from 'vitest'

const script = resolve('bench/system-prompt.mjs')
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const PROMPT = 'You are an agent.\n\n- Harness: Agnes Harness 0.1.0.\n\u4e2d\u6587 "quoted" \\ text'
const temporary: string[] = []

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const header = (hash: string) =>
  JSON.stringify({
    schema: 'agnes-cli-event/v1',
    event: { type: 'request/header', data: { prompt_prefix_hash: hash } },
  })

/** A run's log, the request snapshots its home kept, and an empty place for the result. */
async function run(logLines: string[], stored: unknown[], gzip = false) {
  const root = await mkdtemp(join(tmpdir(), 'agnes-system-prompt-'))
  temporary.push(root)
  const snapshots = join(root, 'model-requests', 'f'.repeat(64))
  await mkdir(snapshots, { recursive: true })
  for (const value of stored) {
    const text = JSON.stringify(value)
    await writeFile(join(snapshots, `${sha256(text)}.blob.json`), text)
  }
  const log = join(root, gzip ? 'agh.jsonl.gz' : 'agh.jsonl')
  const text = logLines.join('\n')
  await writeFile(log, gzip ? gzipSync(text) : text)
  const out = join(root, 'out')
  await mkdir(out)
  const result = await new Promise<{ code: number; stderr: string }>((done) => {
    execFile(process.execPath, [script, log, join(root, 'model-requests'), out], (error, _stdout, stderr) =>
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
  const hash = sha256(`turn\n${PROMPT}`)
  const got = await run(
    [header(hash), header(hash), '{"schema":"agnes-cli-event/v1","event":{"type":"assis'],
    [PROMPT, 'another stored text', [{ name: 'read' }]],
  )
  expect(got).toMatchObject({ code: 0, files: { ['system-prompt.txt']: PROMPT } })
  expect(Object.keys(got.files)).toHaveLength(1)
})

it('writes one file for each prompt a run used', async () => {
  const hashes = [sha256(`turn\n${PROMPT}`), sha256('turn\nsecond')]
  const got = await run(hashes.map(header), [PROMPT, 'second'])
  expect(got.code).toBe(0)
  expect(Object.values(got.files).sort()).toEqual([PROMPT, 'second'].sort())
})

it.each([
  ['the stored text differs by one character', [header(sha256(`turn\n${PROMPT}`))], [`${PROMPT}.`]],
  ['no snapshot was kept', [header(sha256(`turn\n${PROMPT}`))], []],
  ['the log has no hash', ['{"schema":"agnes-cli-event/v1","event":{"type":"turn/start"}}'], [PROMPT]],
  [
    'only some of the prompts are kept',
    [header(sha256(`turn\n${PROMPT}`)), header(sha256('turn\nlost'))],
    [PROMPT],
  ],
])('fails and writes nothing when %s', async (_name, log, stored) => {
  const got = await run(log, stored)
  expect(got.code).toBe(1)
  expect(got.stderr).toMatch(/system prompt/)
  expect(got.files).toEqual({})
})

it('reads a compressed stream, rejects corrupt interior records and never exports other snapshots', async () => {
  const wanted = header(sha256(`turn\n${PROMPT}`))
  const ok = await run([wanted], ['unrelated', PROMPT], true)
  expect(ok).toMatchObject({ code: 0, files: { 'system-prompt.txt': PROMPT } })
  const bad = await run([wanted, '{not json}', wanted], [PROMPT])
  expect(bad.code).not.toBe(0)
  expect(bad.files).toEqual({})
})
