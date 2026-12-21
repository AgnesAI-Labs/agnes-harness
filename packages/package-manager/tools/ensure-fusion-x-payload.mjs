// Vitest global setup: make sure the generated Fusion-X payload exists and is newer than its source.
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildFusionXPayload,
  FUSION_X_RESOURCE_FOLDERS,
  fusionXPayloadDirectory,
  fusionXSourceDirectory,
} from './build-fusion-x-payload.mjs'

const newestSource = (directory) =>
  readdirSync(directory, { withFileTypes: true }).reduce((newest, entry) => {
    const path = join(directory, entry.name)
    return Math.max(newest, entry.isDirectory() ? newestSource(path) : statSync(path).mtimeMs)
  }, statSync(directory).mtimeMs)

/** Rebuild only when the entry or a resource folder is missing or older than any fusion-x source file. */
export async function ensureFusionXPayload(directory = fusionXPayloadDirectory) {
  const entry = join(directory, 'index.mjs')
  const newest = Math.max(
    newestSource(join(fusionXSourceDirectory, 'src')),
    ...FUSION_X_RESOURCE_FOLDERS.map((name) => newestSource(join(fusionXSourceDirectory, name))),
    statSync(join(directory, 'package.json')).mtimeMs,
    statSync(fileURLToPath(import.meta.url)).mtimeMs,
    statSync(fileURLToPath(new URL('./build-fusion-x-payload.mjs', import.meta.url))).mtimeMs,
  )
  const fresh =
    existsSync(entry) &&
    statSync(entry).mtimeMs >= newest &&
    FUSION_X_RESOURCE_FOLDERS.every((name) => existsSync(join(directory, name)))
  if (!fresh) await buildFusionXPayload(directory)
}

export default async function setup() {
  await ensureFusionXPayload()
}
