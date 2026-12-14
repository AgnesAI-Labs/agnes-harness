import { createHash } from 'node:crypto'
import { SKILL_BUNDLE_FRONTMATTER_KEYS, SKILL_BUNDLE_LIMITS } from '@agnes/protocol'
import { isMap, isScalar, isSeq, parseDocument } from 'yaml'

/** Explicit SKILL.md invocation. Omitted flags permit both surfaces. */
export type SkillInvocation = Readonly<{
  modelInvocable: boolean
  userInvocable: boolean
  disabled: boolean
}>

export type SkillFrontmatter = Readonly<{
  name: string
  description: string
  /** A deterministic digest of the reviewed static capability declaration. */
  capabilityHash: string
  invocation: SkillInvocation
}>

const MAX_FRONTMATTER_BYTES = 16 * 1024
export const MAX_NAME_LENGTH = 128
/** Flat disk Skills still take the description from the first nonempty line, truncated here. */
const FLAT_DESCRIPTION_LENGTH = 1024
/** Complete bundles and Skill descriptors share this ceiling, in UTF-16 code units. */
export const MAX_DESCRIPTION_LENGTH = SKILL_BUNDLE_LIMITS.descriptionChars

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')
const FLAG_TRUE = new Set(['true', 'yes', 'on', '1'])
const FLAG_FALSE = new Set(['false', 'no', 'off', '0'])

/** YAML booleans plus case-insensitive true/false, yes/no, on/off, and 1/0. Anything else is invalid. */
function flagBool(value: unknown): { ok: true; value: boolean | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value === 'boolean') return { ok: true, value }
  if (value === 0 || value === 1) return { ok: true, value: value === 1 }
  if (typeof value === 'string') {
    const token = value.trim().toLocaleLowerCase('en-US')
    if (FLAG_TRUE.has(token)) return { ok: true, value: true }
    if (FLAG_FALSE.has(token)) return { ok: true, value: false }
  }
  return { ok: false }
}

function invocationOf(raw: Record<string, unknown>): SkillInvocation | undefined {
  const disabled = flagBool(raw.disable)
  const hideFromModel = flagBool(raw['disable-model-invocation'])
  const user = flagBool(raw['user-invocable'])
  if (!disabled.ok || !hideFromModel.ok || !user.ok) return undefined
  const isDisabled = disabled.value === true
  return Object.freeze({
    disabled: isDisabled,
    modelInvocable: !isDisabled && hideFromModel.value !== true,
    userInvocable: !isDisabled && user.value !== false,
  })
}
const hasControlCharacter = (value: string): boolean =>
  [...value].some((character) => {
    const code = character.charCodeAt(0)
    return code <= 0x1f || code === 0x7f
  })

function staticNode(node: unknown): boolean {
  if (node === null || node === undefined || isScalar(node)) return true
  if (isSeq(node)) return node.items.every(staticNode)
  if (isMap(node)) return node.items.every((pair) => isScalar(pair.key) && staticNode(pair.value))
  return false
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return JSON.stringify(value)
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (typeof value === 'object' && value !== null)
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`
  throw new TypeError('frontmatter is not static')
}

/** Parse bounded YAML, or synthesize metadata for an explicitly named flat disk Skill. */
export function parseSkillDocument(
  source: string,
  flatName?: string,
  complete = false,
): Readonly<{ frontmatter: SkillFrontmatter; body: string }> | undefined {
  if (!source.startsWith('---\n') && !source.startsWith('---\r\n')) {
    if (flatName === undefined) return undefined
    const name = flatName.trim()
    const description = source
      .split(/\r?\n/)
      .map((line) =>
        line
          .trim()
          .replace(/^#{1,6}(?:\s+|$)/, '')
          .trim(),
      )
      .find(Boolean)
      ?.slice(0, FLAT_DESCRIPTION_LENGTH)
    if (!name || !description) return undefined
    const parsed = parseSkillDocument(
      `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n`,
    )
    return parsed ? Object.freeze({ frontmatter: parsed.frontmatter, body: source }) : undefined
  }
  const closing = /^---\r?\n([\s\S]{0,16384}?)^---[ \t]*\r?\n/m.exec(source)
  if (
    !closing?.[1] ||
    closing.index === undefined ||
    Buffer.byteLength(closing[1], 'utf8') > MAX_FRONTMATTER_BYTES
  )
    return undefined
  const doc = parseDocument(closing[1], { uniqueKeys: true, prettyErrors: false })
  if (doc.errors.length || !isMap(doc.contents) || !staticNode(doc.contents)) return undefined
  const data = doc.toJS({ mapAsMap: false })
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const raw = data as Record<string, unknown>
  if (complete && Object.keys(raw).some((key) => !SKILL_BUNDLE_FRONTMATTER_KEYS.includes(key)))
    return undefined
  const name = raw.name
  const description = raw.description
  if (
    typeof name !== 'string' ||
    typeof description !== 'string' ||
    name.length === 0 ||
    name.length > MAX_NAME_LENGTH ||
    description.length === 0 ||
    description.length > MAX_DESCRIPTION_LENGTH ||
    hasControlCharacter(name)
  )
    return undefined
  const invocation = invocationOf(raw)
  if (!invocation) return undefined
  const frontmatter = Object.freeze({
    name,
    description,
    capabilityHash: sha256(canonical(raw)),
    invocation,
  })
  return Object.freeze({ frontmatter, body: source.slice(closing.index + closing[0].length) })
}

export const parseSkillFrontmatter = (source: string): SkillFrontmatter | undefined =>
  parseSkillDocument(source)?.frontmatter

export const normalizeSkillName = (name: string): string =>
  name.trim().normalize('NFKC').toLocaleLowerCase('en-US')
export const skillSha256 = sha256
