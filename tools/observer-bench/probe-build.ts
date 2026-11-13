import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileHash } from './revision.js'

/** Bundle only the measurement overlay; never bundle a product revision into the controller. */
export async function prepareProbe(directory: string) {
  const { build } = createRequire(new URL('../../packages/cli/package.json', import.meta.url))('esbuild') as {
    build(options: Record<string, unknown>): Promise<unknown>
  }
  const path = join(directory, 'observer-probe.mjs')
  await build({
    entryPoints: [fileURLToPath(new URL('./probe.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    outfile: path,
    logLevel: 'silent',
  })
  return { path, sha256: fileHash(path) }
}
