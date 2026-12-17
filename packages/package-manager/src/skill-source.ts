import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  isSkillBundleIgnored,
  isSkillBundlePath,
  SKILL_BUNDLE_FRONTMATTER_KEYS,
  SKILL_BUNDLE_LIMITS,
  type SkillImportResult,
} from '@agnes/protocol'
import { isMap, parseDocument } from 'yaml'
import { containedEntry } from './entry-path.js'
import { PackageError } from './errors.js'

const refused = (code: string): never => {
  throw Object.assign(new Error(code), { code })
}
const MAX_SKILL_MARKDOWN_BYTES = 256 * 1024
type SkillDocumentIssue = { reason: string; diagnostic?: SkillImportResult['diagnostic'] }

function readSkillDocument(
  path: string,
): SkillDocumentIssue | { header: Record<string, unknown>; body: string } {
  const stat = lstatSync(path)
  const file = 'SKILL.md'
  if (stat.size > MAX_SKILL_MARKDOWN_BYTES)
    return {
      reason: 'SKILL_SIZE_LIMIT',
      diagnostic: { file, actual: stat.size, limit: MAX_SKILL_MARKDOWN_BYTES },
    }
  const invalid: SkillDocumentIssue = { reason: 'SKILL_DOCUMENT_INVALID', diagnostic: { file } }
  if (!stat.isFile() || stat.nlink !== 1) return invalid
  const source = readFileSync(path, 'utf8')
  const header = /^---\r?\n([\s\S]{0,16384}?)^---[ \t]*\r?\n/m.exec(source)
  if (!header?.[1] || header.index !== 0) return invalid
  const document = parseDocument(header[1], { uniqueKeys: true, prettyErrors: false })
  if (document.errors.length || document.warnings.length || !isMap(document.contents)) return invalid
  let value: Record<string, unknown>
  try {
    value = document.toJS({ maxAliasCount: 0 })
  } catch {
    return invalid
  }
  const unknown = Object.keys(value).find((key) => !SKILL_BUNDLE_FRONTMATTER_KEYS.includes(key))
  if (unknown)
    return {
      reason: 'SKILL_DOCUMENT_PROFILE_UNSUPPORTED',
      diagnostic: { file, field: unknown.slice(0, 128) },
    }
  const description = value.description
  const limit = SKILL_BUNDLE_LIMITS.descriptionChars
  if (typeof description === 'string' && description.length > limit)
    return {
      reason: 'SKILL_DESCRIPTION_TOO_LONG',
      diagnostic: { file, field: 'description', actual: description.length, limit },
    }
  return { header: value, body: source.slice(header[0].length) }
}

export type BundleMainSkill = Readonly<{ name: string; description: string; body: string }>

/** Read only declared instructions from a verified package, never open its directory to file tools. */
export function readBundleMainSkill(root: string, name: string): BundleMainSkill {
  const file = `skills/${name}/SKILL.md`
  const doc = readSkillDocument(containedEntry(root, file, 'file', 'package.json'))
  if (
    'reason' in doc ||
    doc.header.name !== name ||
    typeof doc.header.description !== 'string' ||
    !doc.header.description.trim() ||
    Object.keys(doc.header).some((key) => key !== 'name' && key !== 'description') ||
    !doc.body.trim()
  )
    throw new PackageError('E_EXT_LOAD', `Invalid main-session Skill: ${file}`, {
      detail: { file, reason: 'bundle-skill' },
    })
  return Object.freeze({ name, description: doc.header.description, body: doc.body })
}

const json = (directory: string, file: string): Record<string, unknown> | undefined => {
  try {
    const path = join(directory, file)
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 1024 * 1024)
      return refused('SKILL_MANIFEST_INVALID')
    const value = JSON.parse(readFileSync(path, 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) return refused('SKILL_MANIFEST_INVALID')
    return value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Reads declarations only. Neither package entry points nor YAML expressions are evaluated. */
export function selectSkillSource(
  directory: string,
  subdirectory?: string,
): { directory?: string; candidates: string[] } & Partial<SkillDocumentIssue> {
  if (subdirectory && !isSkillBundlePath(subdirectory)) return refused('SKILL_PATH_INVALID')
  const selected = subdirectory ? join(directory, subdirectory) : directory
  if (subdirectory) {
    let cursor = directory
    for (const part of subdirectory.split('/')) {
      cursor = join(cursor, part)
      const stat = lstatSync(cursor)
      if (!stat.isDirectory() || stat.isSymbolicLink()) return refused('SKILL_LINK_REFUSED')
    }
  }
  const entries = readdirSync(selected, { withFileTypes: true })
  const pkg = json(selected, 'package.json')
  if (pkg && Object.hasOwn(pkg, 'agnes'))
    return { candidates: [], reason: 'SKILL_NATIVE_PACKAGE_USE_PLUGIN_INSTALL' }
  if (entries.some((entry) => entry.name === 'cordis.patch.yml') || (pkg && Object.hasOwn(pkg, 'dsh')))
    return { candidates: [], reason: 'SKILL_FOREIGN_RUNTIME_UNSUPPORTED' }
  if (entries.some((entry) => entry.name === 'SKILL.md' && entry.isFile())) {
    const doc = readSkillDocument(join(selected, 'SKILL.md'))
    return 'reason' in doc
      ? { candidates: [], ...doc }
      : { directory: resolve(selected), candidates: [subdirectory ?? ''] }
  }
  const candidates: string[] = []
  let visited = 0
  const walk = (path: string, relative: string, depth: number) => {
    if (depth > 6) return
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (++visited > SKILL_BUNDLE_LIMITS.entries) return refused('SKILL_SIZE_LIMIT')
      if (isSkillBundleIgnored(entry.name)) continue
      const name = relative ? `${relative}/${entry.name}` : entry.name
      if (!isSkillBundlePath(name) || entry.isSymbolicLink()) continue
      if (entry.isFile() && entry.name === 'SKILL.md') {
        candidates.push(relative)
        if (candidates.length > 100) return refused('SKILL_SIZE_LIMIT')
      } else if (entry.isDirectory()) walk(join(path, entry.name), name, depth + 1)
    }
  }
  walk(selected, subdirectory ?? '', 0)
  return { candidates: candidates.sort() }
}
