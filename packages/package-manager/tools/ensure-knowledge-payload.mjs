// Vitest global setup: make sure the generated knowledge payload entry exists and is newer than its source.
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildKnowledgePayload, knowledgePayloadDirectory } from './build-knowledge-payload.mjs'

const packages = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
/** Every workspace source bundled into the entry. */
export const knowledgePayloadSources = ['knowledge', 'knowledge-store', 'lexical-search'].map((name) =>
  join(packages, name, 'src'),
)

const newestSource = (directory) =>
  readdirSync(directory, { withFileTypes: true }).reduce((newest, entry) => {
    const path = join(directory, entry.name)
    return Math.max(newest, entry.isDirectory() ? newestSource(path) : statSync(path).mtimeMs)
  }, 0)

/** Rebuild only when index.mjs is missing or older than any bundled source, the manifest or these scripts. */
export async function ensureKnowledgePayload(directory = knowledgePayloadDirectory) {
  const entry = join(directory, 'index.mjs')
  const newest = Math.max(
    // Only the source directories present in this checkout are watched.
    ...knowledgePayloadSources.filter((source) => existsSync(source)).map(newestSource),
    statSync(join(directory, 'package.json')).mtimeMs,
    statSync(fileURLToPath(import.meta.url)).mtimeMs,
    statSync(fileURLToPath(new URL('./build-knowledge-payload.mjs', import.meta.url))).mtimeMs,
  )
  if (existsSync(entry) && statSync(entry).mtimeMs >= newest) return
  await buildKnowledgePayload(directory)
}

export default async function setup() {
  await ensureKnowledgePayload()
}
