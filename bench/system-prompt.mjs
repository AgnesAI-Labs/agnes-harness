// Adapted from the repository's system prompt exporter in b287e68d8.
// Only export strings matching a full request/header digest, never the surrounding records.
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { events } from './stream.mjs'

const [log, source, out] = process.argv.slice(2)
if (!log || !source || !out) {
  console.error(
    'usage: node bench/system-prompt.mjs <log> <model-requests directory or prompt file> <output directory>',
  )
  process.exit(2)
}

const wanted = new Set()
for await (const event of events(log, true)) {
  if (event.type !== 'request/header') continue
  const hash = event.data?.prompt_prefix_hash
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid system prompt hash')
  wanted.add(hash)
}
if (!wanted.size) throw new Error('The log names no system prompt')

const found = new Map()
function collect(text) {
  if (typeof text !== 'string') return
  const hash = createHash('sha256').update('turn\n').update(text).digest('hex')
  if (wanted.has(hash)) found.set(hash, text)
}
const info = await lstat(source)
if (info.isFile()) collect(await readFile(source, 'utf8'))
else if (info.isDirectory()) {
  for (const item of await readdir(source, { recursive: true, withFileTypes: true })) {
    if (!item.isFile() || !item.name.endsWith('.blob.json')) continue
    const value = await readFile(join(item.parentPath, item.name), 'utf8')
    try {
      collect(JSON.parse(value))
    } catch {
      // A partial snapshot is not evidence. Missing matches fail below.
    }
    if (found.size === wanted.size) break
  }
}
if (found.size !== wanted.size) throw new Error('No matching snapshot for every system prompt in the log')

await mkdir(out, { recursive: true, mode: 0o700 })
for (const [hash, text] of found) {
  const name = found.size === 1 ? 'system-prompt.txt' : `system-prompt-${hash}.txt`
  await writeFile(join(out, name), text, { flag: 'wx', mode: 0o600 })
  console.log(`${hash}  ${name}`)
}
