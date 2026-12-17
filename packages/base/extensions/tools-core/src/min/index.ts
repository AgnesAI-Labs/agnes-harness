import type { ToolDef } from '@agnes/extension-api'
import type { FileChangeRecorder } from '../file-change.js'
import { withStaleWriteHint } from '../guards/feedback.js'
import { createEditTool, editTool } from './edit.js'
import { readTool } from './read.js'
import { createWriteTool, writeTool } from './write.js'

// The tools the `minimal-harness` bench switch registers in place of the standard ones of the same
// names. Kept in registration order for the schema snapshots.
export const MIN_TOOLS: readonly ToolDef[] = [readTool, withStaleWriteHint(writeTool), editTool]

/** The file tools one session registers, recording each change it makes. */
export function createMinFileTools(record: FileChangeRecorder): ToolDef[] {
  return [readTool, withStaleWriteHint(createWriteTool(record)), createEditTool(record)]
}
