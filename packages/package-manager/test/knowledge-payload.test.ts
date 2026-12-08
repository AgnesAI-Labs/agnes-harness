import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validatePluginMetadata } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { OPTIONAL_BUNDLED_PACKAGES } from '../src/bundled-plugin-source.js'
import { buildKnowledgePayload } from '../tools/build-knowledge-payload.mjs'
import { ensureKnowledgePayload, knowledgePayloadSources } from '../tools/ensure-knowledge-payload.mjs'

const read = (url: URL) => JSON.parse(readFileSync(url, 'utf8'))
const payloadUrl = new URL('../bundled-plugins/knowledge/', import.meta.url)
const source = read(new URL('../../knowledge/package.json', import.meta.url))
const payload = read(new URL('package.json', payloadUrl))

it('registers the knowledge payload as an optional bundled package with its real identity', () => {
  expect(OPTIONAL_BUNDLED_PACKAGES).toContainEqual({
    name: 'knowledge',
    id: '@agnes/knowledge',
    version: '0.1.0',
    license: 'Apache-2.0',
    ref: 'file:./bundled-plugins/knowledge',
    sourcePath: 'package-manager/bundled-plugins/knowledge',
    build: 'pnpm --filter @agnes/package-manager build:knowledge-payload',
  })
  expect(payload).toMatchObject({ name: '@agnes/knowledge', version: '0.1.0', license: 'Apache-2.0' })
  expect(payload.version).not.toBe('0.0.0')
  expect(payload.agnes.provides).toEqual(['tool'])
  // Only these two are left to the Host; everything else, the store included, is bundled.
  expect(payload.agnes.hostProvidedExternals).toEqual({
    '@agnes/extension-api': '^5.29.0',
    '@agnes/protocol': '0.0.0',
  })
})

it('keeps the payload row identical to packages/knowledge except that installing enables it', () => {
  expect(source.agnes.plugins).toHaveLength(1)
  expect(payload.agnes.plugins).toHaveLength(1)
  const { default: disabled, ...row } = source.agnes.plugins[0]
  expect(disabled).toBe(false)
  expect(payload.agnes.plugins[0]).not.toHaveProperty('default')
  expect(payload.agnes.plugins).toEqual([row])
  expect(row).toEqual({
    export: 'knowledgePlugin',
    id: 'ext:agnes.knowledge/main',
    runtime: 'in-process',
    apiRange: '^5.29.0',
    inject: ['tools', 'hooks', 'self'],
    capabilities: {
      tools: {
        prefix: 'knowledge_',
        names: ['knowledge_claim', 'knowledge_ingest', 'knowledge_read', 'knowledge_search'],
      },
      hooks: ['context'],
      filesystem: { read: ['**'] },
      'network.publicRead': true,
    },
    metadata: row.metadata,
  })
  expect(validatePluginMetadata(row.metadata).ok).toBe(true)
  expect(payload.agnes.metadata).toEqual(row.metadata)
  expect(row.metadata.displayName).toBe('Knowledge base')
  expect(row.metadata.locales['zh-CN'].displayName).toBe('知识库')
  const readme = readFileSync(new URL('README.md', payloadUrl), 'utf8')
  expect(readme).toContain(`Extension API ${row.apiRange.slice(1)}`)
  expect(readme).toContain('Plugins → Marketplace')
  expect(readme).toContain('agh plugins add file:./bundled-plugins/knowledge --yes')
})

it('exports the plugin named by the row from the generated index.mjs', async () => {
  const loaded = await import(/* @vite-ignore */ new URL('index.mjs', payloadUrl).href)
  expect(loaded.knowledgePlugin.inject).toEqual(payload.agnes.plugins[0].inject)
  expect(typeof loaded.knowledgePlugin.apply).toBe('function')
})

it('imports only node built-ins and the two Host-provided modules', () => {
  const text = readFileSync(new URL('index.mjs', payloadUrl), 'utf8')
  // Module statements start a line; bundled code may hold "from" or "import" in strings. A subpath
  // such as @agnes/protocol/memory-expiry is refused by the Host at load, so the match is exact.
  const specifiers = [
    ...text.matchAll(/^(?:import|export)\b[^;'"]*?["']([^"']+)["']/gm),
    ...text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g),
  ].map((match) => match[1]!)
  for (const specifier of specifiers)
    expect(
      specifier.startsWith('node:') || ['@agnes/extension-api', '@agnes/protocol'].includes(specifier),
      `index.mjs imports "${specifier}"`,
    ).toBe(true)
})

it('builds in one step and rebuilds only a missing, stale or out-of-date entry', async () => {
  const temporary = mkdtempSync(join(tmpdir(), 'agnes-knowledge-payload-'))
  const root = join(temporary, 'payload')
  try {
    cpSync(fileURLToPath(new URL('package.json', payloadUrl)), join(root, 'package.json'))
    await ensureKnowledgePayload(root)
    const entry = join(root, 'index.mjs')
    const first = readFileSync(entry, 'utf8')
    const fresh = statSync(entry).mtimeMs
    await ensureKnowledgePayload(root)
    expect(statSync(entry).mtimeMs).toBe(fresh)
    writeFileSync(entry, 'stale')
    utimesSync(entry, 0, 0)
    await ensureKnowledgePayload(root)
    expect(readFileSync(entry, 'utf8')).toBe(first)
    await buildKnowledgePayload(root)
    expect(readdirSync(root).sort()).toEqual(['index.mjs', 'package.json'])
    expect(readdirSync(temporary)).toEqual(['payload'])
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
})

it.each(['knowledge', 'knowledge-store', 'lexical-search'])(
  'rebuilds after a file in packages/%s/src changes',
  async (name) => {
    const directory = knowledgePayloadSources.find((path) => path.endsWith(join(name, 'src')))!
    expect(directory).toBeDefined()
    const file = join(directory, readdirSync(directory).find((entry) => entry.endsWith('.ts'))!)
    const temporary = mkdtempSync(join(tmpdir(), 'agnes-knowledge-payload-'))
    const { atime, mtime } = statSync(file)
    try {
      cpSync(fileURLToPath(new URL('package.json', payloadUrl)), join(temporary, 'package.json'))
      await ensureKnowledgePayload(temporary)
      const entry = join(temporary, 'index.mjs')
      // An entry newer than every input is kept; the same entry older than the changed file is rebuilt.
      const later = new Date(Math.ceil(Date.now() / 1000) * 1000 + 60_000)
      utimesSync(entry, later, later)
      await ensureKnowledgePayload(temporary)
      expect(statSync(entry).mtimeMs).toBe(later.getTime())
      utimesSync(file, atime, new Date(later.getTime() + 60_000))
      await ensureKnowledgePayload(temporary)
      expect(statSync(entry).mtimeMs).not.toBe(later.getTime())
    } finally {
      utimesSync(file, atime, mtime)
      rmSync(temporary, { recursive: true, force: true })
    }
  },
)
