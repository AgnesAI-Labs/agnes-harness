// Writes the system prompt of a run next to its log and proves that the two belong together.
//
//   node bench/system-prompt.mjs <log> <model-requests folder or prompt file> <output folder>
//
// The log (`agh -p --mode stream-json`, plain or .gz) carries only a hash of the system prompt. The text
// is in the request snapshots AGH keeps under `<AGH_HOME>/data/model-requests/`. This finds the text that
// has the logged hash and writes it unchanged: `system-prompt.txt`, or one file named by its hash for
// each prompt when the run used more than one. If a text is missing, or a file is already there, it
// writes nothing and exits with 1. Nothing else of the snapshots is ever written.
//
// Anyone can repeat the check without this script: SHA-256 of the word `turn`, a line feed and the file's
// content is the `prompt_prefix_hash` of the log's `request/header` rows. Giving a published file in
// place of the folder does the same.
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { events } from './stream.mjs'

const [log, source, out] = process.argv.slice(2)
if (!log || !source || !out) {
  console.error(
    'usage: node bench/system-prompt.mjs <log> <model-requests folder or prompt file> <output folder>',
  )
  process.exit(2)
}
const fail = (message) => {
  console.error(message)
  process.exit(1)
}

const wanted = new Set()
try {
  // A run that was killed can end in the middle of a line.
  for await (const event of events(log, true))
    if (event.type === 'request/header') wanted.add(event.data?.prompt_prefix_hash)
} catch (error) {
  fail(`log: ${error.message}`)
}
if (!wanted.size) fail('system prompt: the log names none')
for (const hash of wanted)
  if (!/^[a-f0-9]{64}$/.test(hash)) fail('system prompt: the log carries no valid hash')

const found = new Map()
function collect(text) {
  if (typeof text !== 'string') return
  const hash = createHash('sha256').update('turn\n').update(text).digest('hex')
  if (wanted.has(hash)) found.set(hash, text)
}
if ((await lstat(source)).isFile()) collect(await readFile(source, 'utf8'))
else
  for (const item of await readdir(source, { recursive: true, withFileTypes: true })) {
    if (!item.isFile() || !item.name.endsWith('.blob.json')) continue
    const stored = await readFile(join(item.parentPath, item.name), 'utf8')
    try {
      collect(JSON.parse(stored))
    } catch {
      // A snapshot that was cut off is no evidence; what it leaves missing fails below.
    }
    if (found.size === wanted.size) break
  }
const missing = [...wanted].filter((hash) => !found.has(hash))
if (missing.length) fail(`system prompt: no stored text has the hash the log carries: ${missing.join(', ')}`)

await mkdir(out, { recursive: true, mode: 0o700 })
const present = new Set(await readdir(out))
const files = [...found].map(([hash, text]) => ({
  hash,
  text,
  name: found.size === 1 ? 'system-prompt.txt' : `system-prompt-${hash}.txt`,
}))
for (const { name } of files) if (present.has(name)) fail(`system prompt: ${name} is already there`)
for (const { hash, text, name } of files) {
  await writeFile(join(out, name), text, { flag: 'wx' })
  console.log(`${hash}  ${name}`)
}
