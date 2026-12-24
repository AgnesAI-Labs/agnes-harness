import { copyFile, readFile, rename, writeFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { buildPresentations } from '../../../tools/presentation-build.mjs'

const directory = fileURLToPath(new URL('../bundled-plugins/computer-use/', import.meta.url))
const source = fileURLToPath(new URL('../../computer-use/', import.meta.url))
function entries(platform) {
  const roots = {
    plugin: 'computer-use/src/plugin.ts',
    runtime: 'computer-use/src/runtime/session.ts',
  }
  if (platform === 'darwin') roots.provider = 'computer-use/src/platforms/macos/device.ts'
  if (platform === 'win32') roots.provider = 'cua-windows/src/index.ts'
  return roots
}

export function checkComputerUseGraph(platform, graph) {
  const tasks = entries(platform)
  for (const file of Object.keys(graph.inputs)) {
    if (/(?:^|\/)node_modules\/@sinclair\/typebox\//.test(file)) continue
    if (
      !/^(?:computer-use|cua-contract|cua|cua-macos|cua-windows)\/src\/.+\.ts$/.test(file) ||
      /(?:^|\/)(?:fixtures?|tests?|__tests__|diagnostics|samples?)\/|\.(?:spec|test)\./.test(file) ||
      (platform !== 'darwin' && /^(?:cua-macos\/|computer-use\/src\/platforms\/macos\/)/.test(file)) ||
      (platform !== 'win32' && /^(?:cua-windows\/|computer-use\/src\/platforms\/windows\/)/.test(file))
    )
      throw new Error(`Unexpected plugin dependency: ${file}`)
  }
  const required = {
    plugin: ['cua/src/tool/actions.ts', 'cua/src/tool/protocol.ts'],
    runtime: ['cua/src/review.ts', 'cua/src/dispatch.ts', 'computer-use/src/runtime/connection.ts'],
    provider: platform === 'darwin' ? ['cua-macos/src/launcher.ts'] : ['cua/src/provider.ts'],
  }
  const outputs = Object.values(graph.outputs)
  if (outputs.length !== Object.keys(tasks).length) throw Error('Unexpected Computer Use output count')
  for (const [name, root] of Object.entries(tasks)) {
    const output = outputs.find((out) => out.entryPoint === root)
    if (!output || [root, ...required[name]].some((path) => !(output.inputs[path]?.bytesInOutput > 0)))
      throw Error(`Incomplete Computer Use graph: ${name}`)
    if (
      output.imports.some((item) => !item.external || !item.path.startsWith('node:') || !isBuiltin(item.path))
    )
      throw Error('Unbundled Computer Use dependency')
  }
}

// Audit the production mount and selected adapter independently. They remain
// host-bound until the signed installation is attached to the plugin.
export async function buildComputerUseBackend(platform) {
  const license = await readFile(join(source, 'computer-use/node_modules/@sinclair/typebox/license'), 'utf8')

  const result = await build({
    absWorkingDir: source,
    entryPoints: entries(platform),
    outdir: 'artifacts',
    format: 'esm',
    platform: 'node',
    target: 'node24',
    bundle: true,
    write: false,
    metafile: true,
    legalComments: 'eof',
    banner: { js: '/*!\n' + license.replaceAll('\r\n', '\n') + '\n*/' },
  })
  checkComputerUseGraph(platform, result.metafile)
  const entry = result.outputFiles.find((file) => basename(file.path) === 'plugin.js')
  if (!entry) throw Error('Missing Computer Use entry')
  return { entry, metafile: result.metafile }
}

export async function buildComputerUsePayload({ buildClient = true } = {}) {
  const { entry: backend } = await buildComputerUseBackend(process.platform) // guards-allow-platform: select the build target
  if (buildClient) await buildPresentations({ names: ['computer-use'] })
  await copyFile(join(source, 'cua-ui/src/agnes.client.json'), join(directory, 'src/agnes.client.json'))
  const entry = join(directory, 'index.mjs')
  const temp = entry + '.' + process.pid + '.tmp'
  await writeFile(temp, backend.contents)
  await rename(temp, entry)
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await buildComputerUsePayload()
