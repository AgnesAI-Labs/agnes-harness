// packages/agh-socialforge/index.mjs
//
// AGH Harness entry point for SocialForge.
//
// The folder layout is the contract: every directory under ./skills that holds
// a SKILL.md is published through ctx.skills.register, and every *.mjs file in
// ./tools is imported and asked to register itself through ctx.tools.register.
// Adding or removing a skill or a tool therefore never touches this file.

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PACKAGE_ROOT = fileURLToPath(new URL('.', import.meta.url))
const SKILLS_DIR = join(PACKAGE_ROOT, 'skills')
const TOOLS_DIR = join(PACKAGE_ROOT, 'tools')

const KEY_ALIASES = {
  name: 'name',
  description: 'description',
  when_to_use: 'whenToUse',
  'when-to-use': 'whenToUse',
  whenToUse: 'whenToUse',
  license: 'license',
}

function stripQuotes(value) {
  const trimmed = String(value ?? '').trim()
  if (trimmed.length > 1 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1)
  if (trimmed.length > 1 && trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1)
  return trimmed
}

/** Minimal YAML front matter reader: flat keys plus folded continuation lines. */
export function parseFrontmatter(text) {
  const source = String(text ?? '')
  if (!source.startsWith('---')) return { data: {}, body: source }
  const close = source.indexOf('\n---', 3)
  if (close === -1) return { data: {}, body: source }
  const data = {}
  let key = null
  for (const line of source.slice(3, close).split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (pair) {
      key = KEY_ALIASES[pair[1]] ?? pair[1]
      data[key] = stripQuotes(pair[2])
      continue
    }
    if (key && /^\s+\S/.test(line)) data[key] = `${data[key]} ${line.trim()}`.trim()
  }
  return { data, body: source.slice(close + 4) }
}

/** Publish every skills/<name>/SKILL.md through ctx.skills.register. */
export async function registerSkills(ctx) {
  const register = ctx?.skills?.register
  if (typeof register !== 'function') {
    return { registered: [], skipped: 'ctx.skills.register is not available' }
  }
  let entries
  try {
    entries = await readdir(SKILLS_DIR, { withFileTypes: true })
  } catch {
    return { registered: [], skipped: `no skills folder at ${SKILLS_DIR}` }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  const registered = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const source = join(SKILLS_DIR, entry.name, 'SKILL.md')
    let text
    try {
      text = await readFile(source, 'utf8')
    } catch {
      continue
    }
    const { data, body } = parseFrontmatter(text)
    const name = (data.name || entry.name).trim()
    await register.call(ctx.skills, {
      name,
      description: (data.description || '').trim(),
      whenToUse: (data.whenToUse || '').trim(),
      instructions: body.trim(),
      source,
    })
    registered.push(name)
  }
  return { registered }
}

/** Import every tools/*.mjs and let it register itself through ctx.tools.register. */
export async function registerTools(ctx) {
  let entries
  try {
    entries = await readdir(TOOLS_DIR, { withFileTypes: true })
  } catch {
    return { registered: [], skipped: `no tools folder at ${TOOLS_DIR}` }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  const registered = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue
    const module = await import(pathToFileURL(join(TOOLS_DIR, entry.name)).href)
    if (typeof module.register !== 'function') continue
    const result = await module.register(ctx)
    const names = Array.isArray(result?.registered) ? result.registered : []
    registered.push(...names)
  }
  return { registered }
}

export async function setup(ctx) {
  const skills = await registerSkills(ctx)
  const tools = await registerTools(ctx)
  return { skills, tools }
}

const plugin = {
  name: 'agh-socialforge',
  setup,
}

export { plugin }
export default plugin
