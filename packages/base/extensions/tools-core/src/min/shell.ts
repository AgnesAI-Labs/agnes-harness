import { HARD_BLOCK_RULES, hardBlockedCommand } from '@agnes/core-common/command-table/hard-block'
import type { ToolResult } from '@agnes/extension-api'
import { defineTool } from '@agnes/plugin-runtime'
import { runShellJob } from '../../../jobs/src/min/shell.js'
import { minTasksFor } from '../../../jobs/src/min/tasks.js'
import { type ShellJobs, standaloneShellJobs } from '../../../jobs/src/registry.js'
import { shellFailure } from '../guards/feedback.js'
import { missingArguments, shellArguments } from './aliases.js'
import { ShellModelParams, ShellParams } from './schemas.js'

/** Catch a literal attachment argument in the first Get-Content, including an assignment. */
function powerShellAttachmentPath(command: string): string | undefined {
  const head = /^\s*(?:\$\w+\s*=\s*)?Get-Content[ \t]+/iu.exec(command)
  if (!head) return undefined
  const pathArg = command
    .slice(head[0].length)
    .replace(/^(?:(?:-Raw|-LiteralPath|-Path|-Encoding[ \t]+[\w-]+)[ \t]+)*/iu, '')
  return /^(?:\([ \t]*)?(["']?)(session-file:\/\/[1-9][0-9]*\/[1-9][0-9]*)\1(?=$|[\s,;|)])/u.exec(
    pathArg,
  )?.[2]
}

/**
 * The kernel refuses a hard-blocked command before any policy or approval, and finds the command by
 * the argument this tool declares, `command`. A command sent as `cmd` is not read there, so the same
 * rule is applied to it here, with the kernel's wording and code.
 */
function hardBlock(command: string): ToolResult | undefined {
  const id = hardBlockedCommand(command)
  if (!id) return undefined
  const rule = HARD_BLOCK_RULES.find((candidate) => candidate.id === id)
  return {
    content: [
      {
        type: 'text',
        text: `Refused: this command is hard-blocked (${rule?.description ?? id}) and cannot be approved`,
      },
    ],
    isError: true,
    details: { code: 'POLICY_HARD_BLOCKED' },
  }
}

export function createShellTool(jobs: ShellJobs) {
  const tasks = minTasksFor(jobs)
  return defineTool({
    name: 'shell',
    description:
      'Run a command in the session shell, which is bash where bash is installed. Each call is a new process that starts in the workspace directory; nothing carries over between calls, so use `cd dir && command` to run elsewhere. Standard output and standard error are returned together in the order written, followed by the exit status. Long output is cut to its beginning and end, and the full output is saved to a file whose path is given. A command still running at the timeout continues as a background task, and so does any process a command leaves running with `&`; background: true starts the command as one. Standard input is closed and there is no terminal, so interactive programs do not work.',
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
      invalidArgumentLimit: 5,
    },
    async execute(input, ctx): Promise<ToolResult> {
      const args = shellArguments(input)
      if ('missing' in args) return missingArguments(args.missing)
      if (input.command === undefined) {
        const refused = hardBlock(args.command)
        if (refused) return refused
      }
      if (ctx.platform.shell === 'powershell') {
        const path = powerShellAttachmentPath(args.command)
        if (path)
          return shellFailure(
            ctx,
            'SHELL_ATTACHMENT_REFERENCE',
            `Use read with path ${JSON.stringify(path)} and page with offset and limit. For PowerShell processing, use read with the same path and save_to set to a new workspace file, then pass the saved path to Get-Content.`,
          )
      }
      return runShellJob(tasks, args, ctx)
    },
  })
}
export const shellTool = createShellTool(standaloneShellJobs)
