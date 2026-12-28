// Takes the key out of files, in place: printf %s "$key" | node redact.mjs <file or folder>...
//
// AGH keeps the key in a file of its home, and whatever runs in the container can read that. When the model
// does, the key is in the log. Prints how often it was there.
import { createReadStream } from 'node:fs'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

let secret = ''
for await (const chunk of process.stdin.setEncoding('utf8')) secret += chunk
const key = Buffer.from(secret.trim())
if (!key.length) throw new Error('no key on standard input')

/** Read in pieces: a log can be larger than the memory a container has to spare. */
async function holds(path) {
  let rest = Buffer.alloc(0)
  for await (const chunk of createReadStream(path)) {
    const seen = Buffer.concat([rest, chunk])
    if (seen.includes(key)) return true
    rest = seen.subarray(Math.max(0, seen.length - key.length + 1))
  }
  return false
}
async function* files(path) {
  const found = await stat(path).catch(() => undefined)
  if (found?.isFile()) yield path
  if (found?.isDirectory()) for (const name of await readdir(path)) yield* files(join(path, name))
}

let count = 0
for (const path of process.argv.slice(2))
  for await (const file of files(path)) {
    if (!(await holds(file))) continue
    const parts = (await readFile(file, 'latin1')).split(key.toString('latin1'))
    count += parts.length - 1
    await writeFile(file, parts.join('[key removed]'), 'latin1')
  }
console.log(count)
