import type { ToolDef } from '@agnes/extension-api'

const TEXT_TOOLS = ['ls', 'read', 'grep', 'find']

/** What a bridged call resolves to, naming only rendered tools; scripts otherwise guess from `unknown`. */
export function resultShape(names: readonly string[]): string {
  const text = TEXT_TOOLS.filter((name) => names.includes(name))
  const list = text.length > 1 ? `${text.slice(0, -1).join(', ')} and ${text.at(-1)}` : text[0]
  return (
    "A call resolves to the tool's structured result when it has one, otherwise its text output as one string" +
    (list ? `: ${list} return text, so split or parse it.` : '.') +
    (names.includes('read')
      ? ' read returns numbered rows ("<line>\\t<text>"), one page at a time; call it again with offset for more.'
      : '')
  )
}

/** Render public parameter schemas as TypeScript declarations, retaining required object fields. */
function annotation(value: unknown, depth = 0): string {
  if (!value || typeof value !== 'object' || depth > 32) return 'unknown'
  const s = value as Record<string, unknown>
  if (Object.hasOwn(s, 'const')) return JSON.stringify(s.const)
  if (Array.isArray(s.enum)) return s.enum.map((v) => JSON.stringify(v)).join(' | ') || 'never'
  const union = s.anyOf ?? s.oneOf
  if (Array.isArray(union)) return union.map((v) => annotation(v, depth + 1)).join(' | ') || 'unknown'
  if (Array.isArray(s.type)) return s.type.map((type) => annotation({ ...s, type }, depth + 1)).join(' | ')
  switch (s.type) {
    case 'string':
      return 'string'
    case 'integer':
    case 'number':
      return 'number'
    case 'boolean':
      return 'boolean'
    case 'null':
      return 'null'
    case 'array':
      return 'Array<' + annotation(s.items, depth + 1) + '>'
    case 'object': {
      if (!s.properties || typeof s.properties !== 'object') return 'Record<string, unknown>'
      const required = new Set(Array.isArray(s.required) ? s.required : [])
      return (
        '{ ' +
        Object.entries(s.properties)
          .map(
            ([name, schema]) =>
              JSON.stringify(name) + (required.has(name) ? ': ' : '?: ') + annotation(schema, depth + 1),
          )
          .join('; ') +
        ' }'
      )
    }
    default:
      return 'unknown'
  }
}

export function renderTypeScript(defs: readonly ToolDef[]): string {
  const rendered = defs.filter(
    (t) =>
      t.name !== 'run_code' &&
      !t.meta.deferLoading &&
      !('executionDomain' in t && t.executionDomain === 'host-native-action'),
  )
  return (
    'declare const tools: {\n' +
    rendered
      .map((t) => JSON.stringify(t.name) + ': (args: ' + annotation(t.parameters) + ') => Promise<unknown>;')
      .join('\n') +
    '\n};\n// Await every call. Each cell is a fresh process; top-level await and return are supported.' +
    '\n// ' +
    resultShape(rendered.map((t) => t.name))
  )
}
