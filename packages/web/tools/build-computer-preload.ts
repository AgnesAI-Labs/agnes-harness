import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const web = join(import.meta.dirname, '..')
const desktop = join(web, '../desktop')

/** The sandbox permits Electron, but cannot resolve local modules or vendor assets. */
export async function buildComputerPreload(outfile = join(desktop, 'dist/titlebar.cjs')) {
  const css = [
    require.resolve('@agnes/web-ui/layers.css'),
    require.resolve('@agnes/web-ui/components.css'),
    join(web, 'public/styles/07-approval.css'),
  ]
    .map((file) => readFileSync(file, 'utf8').replace(/^@import .*;$/gm, ''))
    .join('\n')
  await build({
    absWorkingDir: web,
    entryPoints: [join(desktop, 'src/titlebar.cjs')],
    outfile,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2023',
    jsx: 'automatic',
    minify: true,
    external: ['electron'],
    // No optional web assets are fetched by the isolated CJS entry.
    define: {
      'import.meta.url': 'undefined',
      __AGNES_WEB_BUNDLE__: 'false',
      'process.env.NODE_ENV': '"production"',
      __AGH_APPROVAL_CSS__: JSON.stringify(css),
    },
  })
  return outfile
}
