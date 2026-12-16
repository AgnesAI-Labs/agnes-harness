import type { Disposer, ToolDef } from '@agnes/extension-api'
import { type Context, defineAgnesPlugin } from '@agnes/plugin-runtime'
import { type ShellJobs, standaloneShellJobs } from '../../jobs/src/registry.js'
import { type LspSessions, standaloneLsp } from '../../lsp/src/registry.js'
import { type FileChangeRecorder, fileChangeReceipt } from './file-change.js'
import { withStaleWriteHint } from './guards/feedback.js'
import { forgetShellActivity } from './guards/observed.js'
import { createEditTool as createLeanEditTool } from './lean/edit.js'
import { readTool as leanReadTool } from './lean/read.js'
import { createLeanShellTool } from './lean/shell.js'
import { isLeanVariant } from './lean/variant.js'
import { createWriteTool as createLeanWriteTool } from './lean/write.js'
import { createEditTool, editTool } from './tools/edit.js'
import { memoryDeleteTool } from './tools/memory-delete.js'
import { memoryRecallTool } from './tools/memory-recall.js'
import { readTool } from './tools/read.js'
import { createShellTool, shellTool } from './tools/shell.js'
import { todoTool, updatePlanTool } from './tools/todo.js'
import { createWriteTool, writeTool } from './tools/write.js'

// Keep this list in manifest registration order for the public schema snapshots.
export const TOOLS_CORE: readonly ToolDef[] = [
  readTool,
  withStaleWriteHint(writeTool),
  editTool,
  shellTool,
  todoTool,
  updatePlanTool,
  memoryRecallTool,
  memoryDeleteTool,
]

// The placeholder the shell tool puts at the head of its argv, re-exported so the deployment's
// sandbox implementation can substitute an interpreter for it without importing a tool module.
export { SHELL_SENTINEL } from './tools/shell.js'

export function createToolsCoreExtension(
  jobs: ShellJobs = standaloneShellJobs,
  lsp: LspSessions = standaloneLsp,
  preset: Record<string, unknown> = {},
) {
  const logicalChanges = (preset.tools as { logical_changes?: boolean } | undefined)?.logical_changes ?? false
  const observationMs = (preset.tools as { shell_observation_ms?: number } | undefined)?.shell_observation_ms
  // `tools.variant: lean` registers the lean read, write and edit under the same names. A preset has
  // its own Host container, so the two sets never share a registry.
  const lean = isLeanVariant(preset)
  const limitNote = (preset.model as { limit_note?: 'plain' } | undefined)?.limit_note
  return defineAgnesPlugin({
    inject: ['tools', 'hooks', 'eventLog'],
    apply(plugin: Context) {
      const record: FileChangeRecorder = async (input, context) => {
        const receipt = fileChangeReceipt(input, context)
        if (receipt) await plugin.eventLog.append('file-change', receipt)
      }
      const tools = [
        ...(lean
          ? [leanReadTool, withStaleWriteHint(createLeanWriteTool(record)), createLeanEditTool(record)]
          : [
              readTool,
              withStaleWriteHint(createWriteTool(record, lsp)),
              createEditTool(record, lsp, logicalChanges),
            ]),
        lean ? createLeanShellTool(jobs, limitNote) : createShellTool(jobs, observationMs),
        todoTool,
        updatePlanTool,
        memoryRecallTool,
        memoryDeleteTool,
      ]
      const disposers = tools.map((t) => plugin.tools.register(t))
      disposers.push(
        plugin.hooks.register('shutdown', async (_payload, ctx) => {
          forgetShellActivity(ctx.session.key)
          await jobs.closeSession(ctx.session.key, ctx.session.lane)
        }),
      )
      const dispose: Disposer = async () => {
        for (const d of disposers) d()
        await jobs.dispose()
      }
      return dispose
    },
  })
}
export default createToolsCoreExtension()
