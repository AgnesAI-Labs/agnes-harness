import type { ToolDef } from '@agnes/extension-api'
import type { ShellJobs } from '../../../jobs/src/registry.js'
import type { FileChangeRecorder } from '../file-change.js'
import { withStaleWriteHint } from '../guards/feedback.js'
import { createEditTool, editTool } from './edit.js'
import { readTool } from './read.js'
import { createShellTool, shellTool } from './shell.js'
import { createWriteTool, writeTool } from './write.js'

// The tools the `minimal-harness` bench switch registers in place of the standard ones of the same
// names. Kept in registration order for the schema snapshots.
export const MIN_TOOLS: readonly ToolDef[] = [readTool, withStaleWriteHint(writeTool), editTool, shellTool]

/** The tools one session registers: the file tools record each change, the shell runs in `jobs`. */
export function createMinTools(record: FileChangeRecorder, jobs: ShellJobs): ToolDef[] {
  return [
    readTool,
    withStaleWriteHint(createWriteTool(record)),
    createEditTool(record),
    createShellTool(jobs),
  ]
}
