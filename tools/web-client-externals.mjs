import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function readImportMap(
  html = readFileSync(new URL('../packages/web/public/index.html', import.meta.url), 'utf8'),
) {
  const body = html.match(/<script type="importmap">([\s\S]*?)<\/script>/)?.[1]
  if (!body) throw new Error('Client import map is missing')
  return JSON.parse(body).imports
}

/** Resolve plugin externals using the served map with host-only modules excluded. */
export function clientImportMap(html) {
  const imports = readImportMap(html)
  delete imports['@agnes/protocol/workspace-change-summary']
  delete imports['@agnes/sdk/workspace-read-scope']
  return imports
}

/** Check emitted imports (including re-exports and dynamic imports), not build option patterns. */
export function assertClientExternals(metafile, imports = clientImportMap()) {
  for (const [file, output] of Object.entries(metafile.outputs)) {
    for (const item of output.imports) {
      if (!item.external) continue
      const target = Object.hasOwn(imports, item.path) ? imports[item.path] : undefined
      const prefix = Object.keys(imports).find(
        (key) => key.endsWith('/') && item.path.startsWith(key) && imports[key]?.endsWith('/'),
      )
      if (item.kind === 'require-call' || (!target && !prefix))
        throw new Error(
          `Client bundle ${file}: external ${JSON.stringify(item.path)} (${item.kind}) cannot be resolved by the served import map`,
        )
    }
  }
}

/** esbuild package externals also match every subpath; import-map keys are exact. */
export const clientPlatformExternals = {
  name: 'client-platform-externals',
  setup(build) {
    const imports = readImportMap()
    build.onResolve({ filter: /^[^./]/ }, ({ path }) => {
      if (Object.hasOwn(imports, path)) return { path, external: true }
    })
  },
}

export const channelDraftStateEntry = fileURLToPath(
  new URL('../packages/web/src/channels/draft-channel-state.ts', import.meta.url),
)
const channelDraftStateImport = channelDraftStateEntry.replace(/\.ts$/, '.js')

/** The app and the vendor conversation renderer share the read-only channel badge store. */
export const channelDraftStateExternal = {
  name: 'channel-draft-state-external',
  setup(build) {
    build.onResolve({ filter: /\/draft-channel-state\.js$/ }, ({ path, resolveDir }) => {
      if (resolve(resolveDir, path) === channelDraftStateImport)
        return { path: '@agnes/web/channel-draft-state', external: true }
    })
  },
}
