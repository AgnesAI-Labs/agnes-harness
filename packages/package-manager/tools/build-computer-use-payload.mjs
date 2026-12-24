import { copyFile, readFile, rename, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { buildPresentations } from '../../../tools/presentation-build.mjs'

const directory = fileURLToPath(new URL('../bundled-plugins/computer-use/', import.meta.url))
const source = fileURLToPath(new URL('../../computer-use/', import.meta.url))
export async function buildComputerUsePayload({ buildClient = true } = {}) {
  const license = await readFile(join(source, 'computer-use/node_modules/@sinclair/typebox/license'), 'utf8')

  const result = await build({
    entryPoints: [join(source, 'computer-use/src/plugin.ts')],
    format: 'esm',
    platform: 'node',
    target: 'node24',
    bundle: true,
    write: false,
    metafile: true,
    legalComments: 'eof',
    banner: { js: '/*!\n' + license.replaceAll('\r\n', '\n') + '\n*/' },
  })
  // Only the trusted Node entry joins the profile worker. Client assets are built separately.
  for (const path of Object.keys(result.metafile.inputs)) {
    const input = relative(source, resolve(path)).split(sep).join('/')
    if (/(?:^|\/)node_modules\/@sinclair\/typebox\//.test(input)) continue
    if (
      !/^(?:computer-use|cua-contract|cua|cua-macos|cua-windows)\/src\//.test(input) ||
      /(?:^|\/)(?:fixtures?|tests?|__tests__)\/|\.(?:spec|test)\./.test(input)
    )
      throw new Error(`Unexpected plugin dependency: ${path}`)
  }
  for (const output of Object.values(result.metafile.outputs)) {
    if (output.imports.some((item) => item.external && !item.path.startsWith('node:')))
      throw new Error('Unbundled Computer Use dependency')
  }
  if (buildClient) await buildPresentations({ names: ['computer-use'] })
  await copyFile(join(source, 'cua-ui/src/agnes.client.json'), join(directory, 'src/agnes.client.json'))
  const entry = join(directory, 'index.mjs')
  const temp = entry + '.' + process.pid + '.tmp'
  await writeFile(temp, result.outputFiles[0].contents)
  await rename(temp, entry)
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await buildComputerUsePayload()
