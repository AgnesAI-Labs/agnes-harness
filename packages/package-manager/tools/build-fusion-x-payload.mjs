#!/usr/bin/env node
// Bundle packages/fusion-x into the default Fusion-X payload.
// packages/fusion-x stays the only source; the payload index.mjs and its skills/ copy are generated and not committed.
import { cpSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const packageManagerRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
export const fusionXPayloadDirectory = join(packageManagerRoot, 'bundled-plugins', 'fusion-x')
export const fusionXSourceDirectory = join(packageManagerRoot, '..', 'fusion-x')
const fusionXEntry = join(fusionXSourceDirectory, 'src', 'index.ts')
/** The folders the payload ships next to its entry, holding the bundle main skills. */
export const FUSION_X_RESOURCE_FOLDERS = Object.freeze(['skills'])

/** Replace one generated folder in the payload; a stale file left by a removed source file does not survive. */
function copyResource(name, directory) {
  const target = join(directory, name)
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
  try {
    cpSync(join(fusionXSourceDirectory, name), temporary, { recursive: true })
    rmSync(target, { recursive: true, force: true })
    renameSync(temporary, target)
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

/**
 * Write `index.mjs` and the resource folders into the payload directory; host-provided modules stay
 * external. The entry is replaced in one rename, so a concurrent reader sees the old or the new
 * bundle, never a torn one.
 */
export async function buildFusionXPayload(directory = fusionXPayloadDirectory) {
  for (const name of FUSION_X_RESOURCE_FOLDERS) copyResource(name, directory)
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  const entry = join(directory, 'index.mjs')
  const result = await build({
    entryPoints: [fusionXEntry],
    outfile: entry,
    write: false,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: ['node24'],
    external: Object.keys(manifest.agnes?.hostProvidedExternals ?? {}),
    legalComments: 'none',
    logLevel: 'warning',
  })
  const temporary = `${entry}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temporary, result.outputFiles[0].contents)
    renameSync(temporary, entry)
  } finally {
    rmSync(temporary, { force: true })
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await buildFusionXPayload()
