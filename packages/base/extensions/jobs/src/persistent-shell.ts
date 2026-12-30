import { randomUUID } from 'node:crypto'
import type { ProcessExit, ProcessOutput, SandboxProcess } from '@agnes/extension-api'
import { SHELL_SENTINEL, SHELL_STDIN_SENTINEL } from '@agnes/extension-api'

export type ShellName = 'bash' | 'zsh' | 'pwsh'
export type PersistentShellName = ShellName | 'powershell'
export function shellArgv(shell: PersistentShellName, pty: boolean): string[] {
  if (shell === 'powershell' && !pty) return [SHELL_STDIN_SENTINEL]
  if (shell === 'pwsh')
    return pty
      ? ['pwsh', '-NoLogo', '-NoProfile']
      : ['pwsh', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-']
  if (shell === 'bash') return ['bash', '--noprofile', '--norc', pty ? '-i' : '-s']
  if (shell === 'zsh') return ['zsh', '-f', pty ? '-i' : '-s']
  throw new Error('unsupported shell; choose bash, zsh or pwsh')
}
/**
 * What starts a one-shot command, in order of preference. With no shell asked for, a command runs in
 * the interpreter the session shell uses, so the same line works either way; sh only stands in where
 * bash is not installed.
 */
export function oneShotArgvs(command: string, shell: ShellName | undefined, posix: boolean): string[][] {
  if (shell === 'pwsh') return [['pwsh', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]]
  if (shell) return [shellArgv(shell, false)]
  return posix ? [shellArgv('bash', false), ['sh', '-s']] : [[SHELL_SENTINEL, command]]
}
/** The same for a command line a person typed. */
export const typedArgvs = (command: string, posix: boolean): string[][] =>
  posix
    ? [
        ['bash', '-c', command],
        ['sh', '-c', command],
      ]
    : [[SHELL_SENTINEL, command]]

/** Starts the first of `argvs` that is installed. A missing executable ran nothing, so the next is safe. */
export async function openInstalled(
  argvs: readonly string[][],
  open: (argv: string[]) => Promise<SandboxProcess>,
): Promise<SandboxProcess> {
  const [argv, ...rest] = argvs
  try {
    return await open(argv!)
  } catch (error) {
    if (!rest.length || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return openInstalled(rest, open)
  }
}
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'"

/**
 * The first line of every shell a command runs in, where a container memory limit can be read. It raises that shell's `oom_score_adj` to the maximum, which its children inherit, so
 * when the container reaches its memory limit the kernel picks one of the command's processes and
 * not the harness. Raising the value needs no privilege; where the file is missing the line does
 * nothing and prints nothing.
 */
export const PROTECT_HARNESS_PRELUDE = '{ echo 1000 > /proc/self/oom_score_adj; } 2>/dev/null\n'

/** Report the foreground status, then supervise children in the original isolated job group. */
export function oneShotScript(command: string, mark: string, prelude = ''): string {
  const onExit = `__agh_rc=$?; printf "\\n${mark}%s\\n" "$__agh_rc" >&2; wait; printf "${mark}exit\\n" >&2; exit "$__agh_rc"`
  return `${prelude}trap ${quote(onExit)} EXIT\neval ${quote(command)} </dev/null\nexit $?\n`
}

/** Serialized commands execute in the same interpreter. Framing is independent of output retention. */
export class PersistentShell {
  busy = false
  background = false
  private onExit: ((exit: ProcessExit) => void) | undefined
  private initialized = false
  private exited = false
  constructor(
    private readonly process: SandboxProcess,
    private readonly shell: PersistentShellName,
    /** Run once, before the first command (where a memory limit can be read). POSIX shells only. */
    private readonly prelude = '',
  ) {
    void process.exited.then((exit) => {
      this.exited = true
      this.onExit?.(exit)
    })
  }
  run(
    command: string,
    cwd: string | undefined,
    output: (chunk: ProcessOutput) => void,
    foreground: (code: number) => void,
  ): Promise<{ code: number | null; cwd: string; exit?: ProcessExit }> {
    if (this.exited) throw new Error('persistent shell has exited')
    if (this.busy) throw new Error('shell is busy')
    this.busy = true
    this.background = false
    const token = randomUUID().replaceAll('-', '')
    const marker = `\x1e${token}:`
    return new Promise((resolve, reject) => {
      const pending = { stdout: '', stderr: '' },
        ended = { stdout: false, stderr: false }
      let code = -1,
        nextCwd = '',
        settled = false
      const finish = (error?: unknown, exit?: ProcessExit) => {
        if (settled) return
        settled = true
        this.busy = false
        this.background = false
        this.onExit = undefined
        off()
        if (error) reject(error)
        else resolve({ code: exit ? exit.code : code, cwd: nextCwd, ...(exit ? { exit } : {}) })
      }
      const off = this.process.onOutput((chunk) => {
        if (ended[chunk.stream]) return
        let buffer = pending[chunk.stream] + chunk.text
        while (buffer) {
          const start = buffer.indexOf(marker)
          if (start < 0) {
            // Hold only a possible marker prefix. Short progress and timeout output must be visible.
            let keep = Math.min(buffer.length, marker.length - 1)
            while (keep && !buffer.endsWith(marker.slice(0, keep))) keep--
            if (buffer.length > keep)
              output({ stream: chunk.stream, text: buffer.slice(0, buffer.length - keep) })
            pending[chunk.stream] = buffer.slice(buffer.length - keep)
            return
          }
          if (start) output({ stream: chunk.stream, text: buffer.slice(0, start) })
          buffer = buffer.slice(start)
          const end = buffer.indexOf('\x1f')
          if (end < 0) {
            if (buffer.length > 16384) finish(new Error('shell completion frame exceeded limit'))
            else pending[chunk.stream] = buffer
            return
          }
          const frame = buffer.slice(marker.length, end)
          buffer = buffer.slice(end + 1)
          pending[chunk.stream] = ''
          if (chunk.stream === 'stderr' && /^background:\d+$/.test(frame)) {
            this.background = true
            foreground(Number(frame.slice('background:'.length)))
            continue
          }
          if (chunk.stream === 'stdout') {
            const fields = frame.split('\n')
            code = Number(fields.shift())
            nextCwd = fields.join('\n')
          }
          ended[chunk.stream] = true
          if (ended.stdout && ended.stderr) finish()
          return
        }
      })
      this.onExit = (exit) => {
        if (!settled) {
          for (const stream of ['stdout', 'stderr'] as const)
            if (pending[stream]) output({ stream, text: pending[stream] })
          finish(exit.error, exit)
        }
      }
      // An explicit exit runs this trap too. Keep this interpreter and its group joined to the
      // original job until its background children finish, without feeding their bytes to a later call.
      const waitChildren = `if [ -n "$(jobs -p)" ]; then command printf '\\036${token}:background:%s\\037' "$__agh_job_code" >&9; wait; fi`
      const script =
        this.shell === 'pwsh' || this.shell === 'powershell'
          ? `$global:LASTEXITCODE = 0; try { ${cwd ? 'Set-Location -LiteralPath ' + "'" + cwd.replaceAll("'", "''") + "' -ErrorAction Stop; " : ''}. ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(command).toString('base64')}')))); $aghJobCode = if ($?) { 0 } elseif ($LASTEXITCODE) { $LASTEXITCODE } else { 1 } } catch { [Console]::Error.WriteLine($_); $aghJobCode = 1 }; [Console]::Out.Write([char]30 + '${token}:' + $aghJobCode + [char]10 + (Get-Location).Path + [char]31); [Console]::Error.Write([char]30 + '${token}:' + [char]31)\n`
          : `${this.initialized ? '' : `${this.prelude}exec 8>&1 9>&2\n`}trap ${quote('__agh_job_code=$?; ' + waitChildren)} EXIT
${cwd ? 'builtin cd -- ' + quote(cwd) + ' && ' : ''}builtin eval -- ${quote(command)} </dev/null
__agh_job_code=$?; trap - EXIT; ${waitChildren}; command printf '\\036${token}:%s\\n%s\\037' "$__agh_job_code" "$PWD" >&8; command printf '\\036${token}:\\037' >&9\n`
      this.initialized = true
      void this.process.write(script).catch((error: unknown) => finish(error))
    })
  }
}
