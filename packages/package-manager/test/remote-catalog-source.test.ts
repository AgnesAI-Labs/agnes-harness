import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_REMOTE_CATALOG_BASE,
  marketplaceMcpDocument,
  marketplaceSkillDocument,
  REMOTE_CATALOG_BASE_ENV,
  remoteCatalogBase,
} from '../src/remote-catalog-source.js'

const dirs: string[] = []
afterEach(() => {
  delete process.env[REMOTE_CATALOG_BASE_ENV]
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('remote-catalog-source', () => {
  it('resolves explicit base, environment override, blank disable and production default', () => {
    expect(remoteCatalogBase(undefined)).toBe(DEFAULT_REMOTE_CATALOG_BASE)
    expect(DEFAULT_REMOTE_CATALOG_BASE).toBe('https://agnescode.agnes-ai.com')
    process.env[REMOTE_CATALOG_BASE_ENV] = 'https://agnescode-test.agnes-ai.cn'
    expect(remoteCatalogBase(undefined)).toBe('https://agnescode-test.agnes-ai.cn')
    expect(remoteCatalogBase('  https://custom.example  ')).toBe('https://custom.example')
    expect(remoteCatalogBase('')).toBe('')
    expect(marketplaceMcpDocument('')).toBeUndefined()
    expect(marketplaceSkillDocument('')).toBeUndefined()
  })

  it('reads servers.json and skills-manifest.json over HTTP with redirect disabled and size cap', async () => {
    const requested: string[] = []
    const fetcher: typeof fetch = async (input, init) => {
      requested.push(String(input))
      expect(init?.redirect).toBe('error')
      const body = String(input).endsWith('servers.json')
        ? JSON.stringify([{ id: 'fetch', name: 'Fetch', command: 'uvx mcp-server-fetch' }])
        : JSON.stringify({ skills: [{ id: 'demo', name: 'demo', description: 'Demo skill' }] })
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const readMcp = marketplaceMcpDocument('https://agnescode.agnes-ai.com', fetcher)
    const readSkills = marketplaceSkillDocument('https://agnescode.agnes-ai.com', fetcher)
    expect(readMcp).toBeDefined()
    expect(readSkills).toBeDefined()
    await expect(readMcp?.(new AbortController().signal)).resolves.toEqual([
      { id: 'fetch', name: 'Fetch', command: 'uvx mcp-server-fetch' },
    ])
    await expect(readSkills?.(new AbortController().signal)).resolves.toEqual({
      skills: [{ id: 'demo', name: 'demo', description: 'Demo skill' }],
    })
    expect(requested).toEqual([
      'https://agnescode.agnes-ai.com/servers.json',
      'https://agnescode.agnes-ai.com/skills-manifest.json',
    ])
  })

  it('supports file: directory mirrors and rejects invalid URLs with credentials or query on skill feed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-remote-catalog-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'servers.json'), JSON.stringify([{ id: 'local-mcp' }]))
    writeFileSync(join(dir, 'skills-manifest.json'), JSON.stringify({ skills: [] }))
    const readMcp = marketplaceMcpDocument(`file:${dir}`)
    const readSkills = marketplaceSkillDocument(`file:${dir}`)
    expect(readMcp).toBeDefined()
    expect(readSkills).toBeDefined()
    await expect(readMcp?.(new AbortController().signal)).resolves.toEqual([{ id: 'local-mcp' }])
    await expect(readSkills?.(new AbortController().signal)).resolves.toEqual({ skills: [] })

    expect(marketplaceMcpDocument('https://user:pass@example.com')).toBeUndefined()
    expect(marketplaceSkillDocument('https://example.com?token=1')).toBeUndefined()
  })
})
