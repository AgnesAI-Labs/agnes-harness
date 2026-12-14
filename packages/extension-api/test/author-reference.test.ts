import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { checkManifest, PLUGIN_FACET_NAMES, THEME_TOKEN_NAMES } from '../src/index.js'

const root = new URL('../../../', import.meta.url)
// The generator owns the reference: `reference` is its machine-readable contract and `text` the
// document body it writes to docs/reference.
const { generateReference, outputs } = await import(new URL('tools/authoring/reference.mjs', root).href)
const { reference: authorContract, text: authorReference } = generateReference()

it('keeps the generated author reference and bilingual docs matched to the public API declarations', () => {
  for (const [path, expected] of Object.entries(outputs()))
    expect(readFileSync(new URL(path, root), 'utf8'), path).toBe(expected)
  expect([...authorContract.declaredFacets].sort()).toEqual([...PLUGIN_FACET_NAMES].sort())
  expect(authorContract.facets.some((s: string) => /readonly sideCall/.test(s))).toBe(false)
  expect(authorReference).toContain('sideCall is declaration-only')
  expect(authorContract.toolMembers).toContain('fs')
  expect(authorContract.toolMembers).toContain('store')
  expect(authorContract.execute).toBe('execute(args: Static<P>, ctx: ToolContext): Promise<ToolResult>')
  expect(authorReference).toContain('WORKSPACE access')
  expect(authorReference).toContain('capabilities.store: true')
})

it('advertises exactly the tokens accepted by the install validator, including text tokens and mixed invalid input', async () => {
  const { applySkinTokens } = await import(new URL('packages/web-foundation/src/skin.ts', root).href)
  const { applyTheme } = await import(new URL('packages/web-foundation/src/theme.ts', root).href)
  const values = new Map(),
    classes = new Map()
  const target = {
    classList: { toggle: (name: string, value: boolean) => classes.set(name, value) },
    style: {
      setProperty: (name: string, value: string) => values.set(name, value),
      removeProperty: (name: string) => values.delete(name),
    },
  }
  expect(authorContract.skinModes).toEqual(['light', 'dark'])
  for (const mode of authorContract.skinModes) {
    applyTheme(target, mode)
    applySkinTokens(
      target,
      { tokens: { '--agnes-text-primary': { light: 'light-value', dark: 'dark-value' } } },
      mode,
      [],
    )
    expect(classes.get(authorContract.darkClass)).toBe(mode === 'dark')
    expect(values.get('--agnes-text-primary')).toBe(`${mode}-value`)
  }
  expect(authorContract.tokens).toEqual([...THEME_TOKEN_NAMES])
  const manifest = {
    id: 'author/reference',
    version: '1.0.0',
    apiRange: '^5.0.0',
    entry: './index.mjs',
    capabilities: { ui: true },
    contributes: {
      skins: [
        {
          id: 'reference',
          name: 'Reference',
          css: './skin.css',
          tokens: Object.fromEntries(
            authorContract.tokens.map((token: string) => [token, { light: '#fff', dark: '#111' }]),
          ),
        },
      ],
    },
  }
  expect(checkManifest(manifest).ok).toBe(true)
  expect(authorContract.tokens).toContain('--agnes-text-primary')
  const skin = manifest.contributes.skins[0]
  if (!skin) throw new Error('Missing test skin')
  // One token outside the whitelist refuses the manifest, though every other token is valid.
  const invalidToken = '--agnes-not-a-token'
  expect(authorContract.tokens).not.toContain(invalidToken)
  skin.tokens[invalidToken] = { light: '#fff', dark: '#111' }
  expect(checkManifest(manifest).ok).toBe(false)
  delete skin.tokens[invalidToken]
  expect(
    checkManifest({
      ...manifest,
      contributes: { skins: [{ ...skin, tokens: { '--agnes-text-primary': { light: '#fff' } } }] },
    }).ok,
  ).toBe(false)
})
