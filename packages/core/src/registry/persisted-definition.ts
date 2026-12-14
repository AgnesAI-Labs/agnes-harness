import type { RegisteredTool } from './tools.js'

/** A saved fingerprint still describes this registration. */
export function persistedDefinitionMatches(tool: RegisteredTool, persisted: string): boolean {
  return tool.definitionFingerprint === persisted
}
