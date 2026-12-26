import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const { build } = createRequire(new URL('../packages/web-ui/package.json', import.meta.url))('esbuild')

/** All diagram implementations stay in one offline, lazily loaded sandbox bundle. */
export function buildMermaidPreview(webOutput) {
  return build({
    absWorkingDir: fileURLToPath(new URL('../packages/web/', import.meta.url)),
    entryPoints: [fileURLToPath(new URL('../packages/web/tools/mermaid-preview-entry.js', import.meta.url))],
    outfile: join(webOutput, 'vendor', 'mermaid-preview.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2023'],
    minify: true,
    metafile: true,
  })
}
