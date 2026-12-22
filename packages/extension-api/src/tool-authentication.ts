export function parameterObject(root: object) {
  const definitions = (root as Record<string, unknown>).$defs
  let schema: unknown = root
  const visited = new Set<unknown>()
  while (schema && typeof schema === 'object' && !Array.isArray(schema)) {
    const row = schema as Record<string, unknown>
    if (row.$ref === undefined && row.type === 'object') return row
    if (visited.has(schema)) break
    visited.add(schema)
    if (typeof row.$ref !== 'string') break
    const key = row.$ref.startsWith('#/$defs/')
      ? row.$ref.slice('#/$defs/'.length).replace(/~1/g, '/').replace(/~0/g, '~')
      : row.$ref
    if (
      !definitions ||
      typeof definitions !== 'object' ||
      Array.isArray(definitions) ||
      !Object.hasOwn(definitions, key)
    )
      break
    schema = (definitions as Record<string, unknown>)[key]
  }
}

function fields(schema: Record<string, unknown>) {
  return Object.entries(schema.properties ?? {}).filter(
    ([, prop]) => prop && typeof prop === 'object' && prop['x-agnes-authentication'] === true,
  )
}

export function authenticationProblem(schema: Record<string, unknown>) {
  const entries = fields(schema)
  if (entries.length > 32) return 'parameters: at most 32 authentication fields are supported'
  if (entries.some(([key, prop]) => key.length > 64 || prop.type !== 'string'))
    return 'parameters: authentication fields must be strings with names of at most 64 characters'
}

/** Called only on the immutable schema admitted by checkToolDef. */
export function toolAuthentication(parameters: unknown) {
  const schema = parameters && typeof parameters === 'object' ? parameterObject(parameters) : undefined
  const authenticationArgs = schema ? fields(schema).map(([key]) => key) : []
  return authenticationArgs.length ? { authenticationArgs } : {}
}
