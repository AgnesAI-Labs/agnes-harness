import { closeSync, mkdirSync, openSync, renameSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'

export type TerminalShell = 'bash' | 'zsh' | 'pwsh'

/** A person's interactive terminal. */
export function terminalArgv(shell: TerminalShell): string[] {
  if (shell === 'pwsh') return ['pwsh', '-NoLogo', '-NoProfile']
  if (shell === 'bash') return ['bash', '--noprofile', '--norc', '-i']
  if (shell === 'zsh') return ['zsh', '-f', '-i']
  throw new Error('unsupported shell; choose bash, zsh or pwsh')
}

/** Models write bash; `sh` runs the same script where bash is not installed. */
export const BASH_ARGV = ['bash', '--noprofile', '--norc', '-s']
export const SH_ARGV = ['sh', '-s']

const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'"

/**
 * The script one command runs as. Standard error joins standard output, so the two are read in the
 * order they were written; the supervision marks go to the original standard error, kept on fd 9.
 * The mark with the command's status is written when the command ends, then the shell waits for the
 * processes it left running with `&`. `pathSuffix` is a directory appended to PATH.
 */
export function oneShotScript(command: string, mark: string, pathSuffix: string): string {
  const onExit = `__agh_rc=$?; printf "\\n${mark}%s\\n" "$__agh_rc" >&9; wait; printf "${mark}exit\\n" >&9; exit "$__agh_rc"`
  return `exec 9>&2 2>&1\nPATH="\${PATH:+$PATH:}"${quote(pathSuffix)}\ntrap ${quote(onExit)} EXIT\neval ${quote(command)} </dev/null\nexit $?\n`
}

/** A log stops growing here, so a command that never stops printing cannot fill the disk. */
const LOG_MAX_BYTES = 64 * 1024 * 1024

/** The whole output of one command as a plain file, written as it arrives so it can be tailed. */
export class OutputLog {
  private fd: number | undefined
  private bytes = 0

  constructor(public path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.fd = openSync(path, 'w', 0o600)
  }

  write(text: string): void {
    if (this.fd === undefined || this.bytes >= LOG_MAX_BYTES) return
    this.bytes += writeSync(this.fd, text)
    if (this.bytes >= LOG_MAX_BYTES) writeSync(this.fd, `\n[log stopped at ${LOG_MAX_BYTES} bytes]\n`)
  }

  /** The file keeps receiving output under its new name. */
  rename(name: string): void {
    const next = join(dirname(this.path), name)
    renameSync(this.path, next)
    this.path = next
  }

  close(): void {
    if (this.fd === undefined) return
    closeSync(this.fd)
    this.fd = undefined
  }
}
