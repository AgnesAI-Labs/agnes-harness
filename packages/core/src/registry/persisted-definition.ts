import type { ToolDef } from '@agnes/extension-api'
import { fingerprintToolDefinition, type RegisteredTool, type ToolSource } from './tools.js'

/**
 * The built-in discovery tool. This comparison stays outside registry/tools.ts because that file
 * is a Host identity gate and must not name official sources.
 */
function queryOnlyToolSearch(tool: RegisteredTool): boolean {
  return (
    tool.name === 'tool_search' &&
    tool.source.source === 'agnes/mcp-search' &&
    tool.source.trust === 'builtin' &&
    tool.packageIdentity === '@agnes/base'
  )
}

/** The previous tool_search schema had no optional source. Only that field is ignored. */
function withoutSearchSource(parameters: ToolDef['parameters']): ToolDef['parameters'] {
  const schema = parameters as { properties?: Record<string, unknown>; required?: unknown }
  if (!schema.properties || !Object.hasOwn(schema.properties, 'source')) return parameters
  const properties = { ...schema.properties }
  delete properties.source
  const required = Array.isArray(schema.required)
    ? schema.required.filter((item) => item !== 'source')
    : schema.required
  return { ...parameters, properties, required }
}

function sourceOf(tool: RegisteredTool): ToolSource {
  return {
    source: tool.source.source,
    trust: tool.source.trust,
    ...(tool.packageIdentity === undefined ? {} : { packageIdentity: tool.packageIdentity }),
    ...(tool.packageVersion === undefined ? {} : { packageVersion: tool.packageVersion }),
  }
}

/**
 * A saved fingerprint still describes this registration. A query-only tool_search call from the
 * schema before the optional source stays runnable; any other definition change does not.
 */
export function persistedDefinitionMatches(tool: RegisteredTool, persisted: string): boolean {
  if (tool.definitionFingerprint === persisted) return true
  if (!queryOnlyToolSearch(tool)) return false
  const parameters = withoutSearchSource(tool.parameters)
  if (parameters === tool.parameters) return false
  return fingerprintToolDefinition({ ...tool, parameters }, sourceOf(tool)) === persisted
}
