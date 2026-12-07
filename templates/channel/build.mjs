import { copyFile, mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
await mkdir(resolve(root, 'dist'), { recursive: true })
await copyFile(resolve(root, 'src/channel-manifest.json'), resolve(root, 'dist/channel-manifest.json'))

// For standalone npm/tgz distribution with third-party IM SDK dependencies, you can replace
// the copy step above with an esbuild bundle keeping `@agnes/plugin-runtime`,
// `@agnes/plugin-runtime/channel-contract`, `@agnes/extension-api`, and `@agnes/protocol` external.
