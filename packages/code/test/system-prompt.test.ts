import { readFileSync } from 'node:fs'
import { CONTEXT_ENTRY_NAMES, sanitize } from '@agnes/core'
import { describe, expect, it } from 'vitest'
import { defaultSystemPrompt, loadSystemPrompt } from '../src/index.js'

const file = readFileSync(new URL('../prompts/system.md', import.meta.url))
const text = file.toString('utf8')
const sent = (config: Parameters<typeof defaultSystemPrompt.compose>[0] = {}) =>
  defaultSystemPrompt
    .compose(config, defaultSystemPrompt.defaults())
    .map((section) => section.text)
    .join('\n\n')

describe('the system prompt', () => {
  it('is the file, byte for byte: 3,694 bytes, no trailing newline, nothing filled in', () => {
    expect(file.byteLength).toBe(3694)
    expect(text.endsWith('\n')).toBe(false)
    expect(loadSystemPrompt()).toBe(text)
    expect(Buffer.from(sent()).equals(file)).toBe(true)
    // Scrubbing leaves it as it is, so what is minted into a request is still the file.
    expect(sanitize(text)).toBe(text)
  })

  it('has no placeholder and opens with who the model is', () => {
    expect(text).not.toMatch(/[{}]/)
    expect(
      text.startsWith('You are Agnes, a coding agent built by Agnes AI, running in Agnes Harness.'),
    ).toBe(true)
  })

  it('is the same text every time it is composed', () => {
    expect(sent()).toBe(sent())
    expect(defaultSystemPrompt.defaults()).toHaveLength(1)
  })

  it('names only the tools, context entries, tags and kinds that exist', () => {
    const quoted = [...text.matchAll(/`([^`]*)`/g)].map((match) => match[1] as string)
    const tools = ['read', 'edit', 'write', 'shell', 'agent']
    const entries: readonly string[] = CONTEXT_ENTRY_NAMES
    // Commands, file names and formats the prompt quotes that are neither a tool nor an entry.
    const literals = [
      'cat',
      'find',
      'sed',
      'rg',
      'rg --files',
      'grep -rn',
      'AGENTS.md',
      'CLAUDE.md',
      'path:line',
      'removed="true"',
    ]
    const kinds: string[] = []
    const tags: string[] = []
    const names: string[] = []
    for (const item of quoted) {
      const kind = /^kind="([^"]*)"$/.exec(item)
      const tag = /^<([^>]*)>$/.exec(item)
      if (kind) kinds.push(kind[1] as string)
      else if (tag) tags.push(tag[1] as string)
      else if (!literals.includes(item)) names.push(item)
    }
    expect(kinds.sort()).toEqual(['context', 'notice', 'summary', 'task'])
    expect(tags.sort()).toEqual(['file', 'harness'])
    for (const name of names) expect([...tools, ...entries], name).toContain(name)
    expect([...new Set(names.filter((name) => tools.includes(name)))].sort()).toEqual([...tools].sort())
    // `shell` names a tool and an entry alike.
    expect([...new Set(names.filter((name) => entries.includes(name)))].sort()).toEqual([
      'date',
      'run',
      'shell',
      'workspace',
    ])
    // Outside the quoted names, the only markup is the two tags.
    expect([...text.replace(/`[^`]*`/g, '').matchAll(/<\/?[a-z][^>]*>/gi)].map((m) => m[0])).toEqual([])
  })

  it('still takes a deployment override: a replacement, or text around the file', () => {
    expect(sent({ fullOverride: 'Only this.' })).toBe('Only this.')
    expect(sent({ personaPrefix: 'Before.', personaSuffix: 'After.' })).toBe(`Before.\n\n${text}\n\nAfter.`)
  })
})
