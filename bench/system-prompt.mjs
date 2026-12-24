// Writes the system prompt of a run next to its log and proves the two belong together.
//
//   node bench/system-prompt.mjs <log> <model-requests folder> <output folder>
//
// The log (`agh -p --mode stream-json`) carries only a hash of the system prompt. The text itself is in
// the request snapshots AGH keeps under `<AGH_HOME>/data/model-requests/`. This looks up the text that
// has the logged hash and writes it unchanged, one file for each prompt the run used. If any of them has
// no such text it writes nothing and exits with 1.
//
// Anyone can repeat the check without this script: SHA-256 of the word `turn`, a line feed and the file's
// content is the `prompt_prefix_hash` of the log's `request/header` rows.
import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const [log, snapshots, out] = process.argv.slice(2)
if (!log || !snapshots || !out) {
  console.error('usage: node bench/system-prompt.mjs <log> <model-requests folder> <output folder>')
  process.exit(2)
}

const promptHash = (text) => createHash('sha256').update(`turn\n${text}`).digest('hex')

/** A run that was killed can end in the middle of a line. */
function parse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const wanted = new Set()
for (const line of (await readFile(log, 'utf8')).split('\n')) {
  const event = parse(line)?.event
  if (event?.type === 'request/header') wanted.add(event.data.prompt_prefix_hash)
}

const found = new Map()
for (const name of await readdir(snapshots, { recursive: true })) {
  if (!name.endsWith('.blob.json')) continue
  const text = parse(await readFile(join(snapshots, name), 'utf8'))
  if (typeof text === 'string' && wanted.has(promptHash(text))) found.set(promptHash(text), text)
}

const missing = [...wanted].filter((hash) => !found.has(hash))
if (wanted.size === 0 || missing.length > 0) {
  console.error(
    wanted.size === 0
      ? 'the log names no system prompt'
      : `no stored system prompt has the hash the log carries: ${missing.join(', ')}`,
  )
  process.exit(1)
}
for (const [hash, text] of found) {
  const file = join(out, `system-prompt-${hash.slice(0, 8)}.txt`)
  await writeFile(file, text)
  console.log(`${file} ${hash}`)
}
