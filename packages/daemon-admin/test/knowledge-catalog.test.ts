import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { discoverLocalExamples } from '../src/packages/local-examples.js'

it('lists the optional knowledge base in the built-in catalog with its tool tag and display text', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-knowledge-catalog-'))
  try {
    const catalog = await discoverLocalExamples(root)
    const result = await catalog.read({ offline: true })
    expect(result.entries.find((entry) => entry.id === '@agnes/knowledge')).toMatchObject({
      version: '0.1.0',
      sourceId: 'builtin-plugins',
      source: { type: 'file', ref: 'file:./bundled-plugins/knowledge' },
      provides: ['tool'],
      metadata: { displayName: 'Knowledge base', locales: { 'zh-CN': { displayName: '知识库' } } },
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
