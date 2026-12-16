import type { ToolResult } from '@agnes/extension-api'
import { defineTool } from '@agnes/plugin-runtime'
import type { ShellJobs } from '../../../jobs/src/registry.js'
import { runShellJob } from '../../../jobs/src/shell.js'
import { ShellModelParams, ShellParams } from './schemas.js'

/**
 * The longest one call waits in the foreground, in seconds. Long enough for a build or a test run:
 * the lean tool set has no tool that waits for a background task, so a command the model needs the
 * result of is best waited for in the call that started it. The preset's `tools.timeouts.shell`
 * has to allow it.
 */
export const LEAN_SHELL_TIMEOUT_MAX_S = 3600

/**
 * The lean shell: three parameters over the same job runner as the standard tool. Every call is a
 * fresh process, and a command that outlives its wait continues as a background task.
 */
export function createLeanShellTool(jobs: ShellJobs, limitNote?: 'plain') {
  return defineTool({
    name: 'shell',
    description:
      'Run a command in the session shell, which is bash where bash is installed. Each call is a new process that starts in the workspace directory; nothing carries over between calls, so use `cd dir && command` to run elsewhere. Standard output is returned first, then standard error under [stderr], then the exit status. Long output is cut and the full output is stored at a path the result gives, which read can open. A command still running at the timeout continues as a background task; for a build or test run you need the result of, set a timeout long enough to wait for it. A process a command leaves running with `&` also continues, and background: true starts the command as a background task. The result of a background task is delivered to you when it ends, and stop ends one early. Standard input is closed and there is no terminal, so interactive programs do not work.',
    parameters: ShellParams,
    modelParameters: ShellModelParams,
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: 'never',
      costHint: {},
      deferLoading: false,
      commandArg: 'command',
    },
    execute(args, ctx): Promise<ToolResult> {
      const seconds = args.timeout === undefined ? undefined : Number(args.timeout)
      return runShellJob(
        jobs,
        {
          command: args.command,
          ...(seconds === undefined ? {} : { timeoutMs: Math.min(seconds, LEAN_SHELL_TIMEOUT_MAX_S) * 1000 }),
          ...(String(args.background) === 'true' ? { background: true } : {}),
          persistent: false,
          timeoutToBackground: true,
          // A non-zero exit is often the answer (no match, a failing test); the status says it.
          failureAdvice: false,
          ...(limitNote ? { limitNote } : {}),
        },
        ctx,
        LEAN_SHELL_TIMEOUT_MAX_S * 1000,
      )
    },
  })
}
