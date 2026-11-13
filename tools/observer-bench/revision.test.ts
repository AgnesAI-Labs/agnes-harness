import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { resolvePublicExport } from './revision.js'

const roots: string[] = []
const tree = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'observer-import-')))
  roots.push(root)
  mkdirSync(join(root, 'packages/cli'), { recursive: true })
  writeFileSync(join(root, 'packages/cli/package.json'), '{"name":"cli","type":"module"}')
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
it('resolves declared exports from each checkout owner and rejects another checkout through a symlink', () => {
  const baseline = tree(),
    candidate = tree()
  for (const [root, label] of [
    [baseline, 'baseline'],
    [candidate, 'candidate'],
  ] as const) {
    const pkg = join(root, 'node_modules/@agnes/sdk')
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'package.json'), '{"name":"@agnes/sdk","exports":{".":"./index.js"}}')
    writeFileSync(join(pkg, 'index.js'), `export const revision = '${label}'`)
    expect(resolvePublicExport(root, '@agnes/sdk')).toBe(join(pkg, 'index.js'))
    expect(() => resolvePublicExport(root, '@agnes/sdk/private')).toThrow()
  }
  rmSync(join(baseline, 'node_modules/@agnes/sdk'), { recursive: true })
  symlinkSync(join(candidate, 'node_modules/@agnes/sdk'), join(baseline, 'node_modules/@agnes/sdk'))
  expect(() => resolvePublicExport(baseline, '@agnes/sdk')).toThrow(/outside.*checkout/)
})
