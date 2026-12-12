import { createHash } from 'node:crypto'
import { type McpRemoteTool, mcpPublicToolName, mcpServerConfigFromDefinition } from '@agnes/base'
import { jcs, type McpServerDefinitionInput } from '@agnes/protocol'

export function fixtureTool(name: string, description = name): McpRemoteTool {
  return { name, description, inputSchema: { type: 'object' } }
}

/** Seed an administrator decision for known fixture definitions without a second connection. */
export function approvedMcpDefinition(
  definition: McpServerDefinitionInput,
  tools: readonly McpRemoteTool[],
  readOnly = false,
): McpServerDefinitionInput {
  const { source } = mcpServerConfigFromDefinition(definition).toolReview
  const names = new Set<string>()
  const toolReviews = tools.map((tool) => {
    const name = mcpPublicToolName(definition.serverId, tool.name, names)
    names.add(name)
    return {
      digest: createHash('sha256')
        .update(jcs([source, name, tool]))
        .digest('hex'),
      decision: 'approved' as const,
      reason: 'Verified fixture definition',
      ...(readOnly ? { readOnly: true } : {}),
    }
  })
  return { ...definition, toolReviews }
}
