import type { Disposer, ToolDef } from '@agnes/extension-api'
import { type Context, defineAgnesPlugin } from '@agnes/plugin-runtime'
import { minTasksFor } from '../../jobs/src/min/tasks.js'
import { type ShellJobs, standaloneShellJobs } from '../../jobs/src/registry.js'
import { type LspSessions, standaloneLsp } from '../../lsp/src/registry.js'
import { type FileChangeRecorder, fileChangeReceipt } from './file-change.js'
import { withStaleWriteHint } from './guards/feedback.js'
import { forgetShellActivity } from './guards/observed.js'
import { createMinTools } from './min/index.js'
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
  // Bench build only: the eval-harness changes this preset turns on (`tools.eval_tweaks`).
  const presetTools = preset.tools as { eval_tweaks?: readonly string[]; timeout_ms?: number } | undefined
  const tweak = (name: string) => presetTools?.eval_tweaks?.includes(name) === true
  const noChunkAdvice = tweak('no-write-chunk-advice')
  // `minimal-harness`: the reference harness's tools replace the standard ones of the same names.
  const minimal = tweak('minimal-harness')
  const shellTweaks = {
    noRetryHint: tweak('no-retry-hint'),
    shortText: tweak('short-shell-text'),
    plainArgs: tweak('plain-shell-args'),
    ...(presetTools?.timeout_ms ? { defaultTimeoutMs: presetTools.timeout_ms } : {}),
  }
  return defineAgnesPlugin({
    inject: ['tools', 'hooks', 'eventLog'],
    apply(plugin: Context) {
      const record: FileChangeRecorder = async (input, context) => {
        const receipt = fileChangeReceipt(input, context)
        if (receipt) await plugin.eventLog.append('file-change', receipt)
      }
      const tools = [
        ...(minimal
          ? createMinTools(record, jobs)
          : [
              readTool,
              withStaleWriteHint(createWriteTool(record, lsp, noChunkAdvice)),
              createEditTool(record, lsp, logicalChanges, noChunkAdvice),
              createShellTool(jobs, observationMs, shellTweaks),
            ]),
        todoTool,
        updatePlanTool,
        memoryRecallTool,
        memoryDeleteTool,
      ]
      // Under `minimal-harness` the commands' output files and task numbers close with the registry.
      const sessions = minimal ? minTasksFor(jobs) : jobs
      const disposers = tools.map((t) => plugin.tools.register(t))
      disposers.push(
        plugin.hooks.register('shutdown', async (_payload, ctx) => {
          forgetShellActivity(ctx.session.key)
          await sessions.closeSession(ctx.session.key, ctx.session.lane)
        }),
      )
      const dispose: Disposer = async () => {
        for (const d of disposers) d()
        await sessions.dispose()
      }
      return dispose
    },
  })
}
export default createToolsCoreExtension()
