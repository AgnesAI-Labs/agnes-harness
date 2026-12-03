import { type EngineExit, type ExternalCommand, ExternalProcess } from './transport.js'

export type { EngineExit } from './transport.js'

export type EngineCommand = ExternalCommand & { args: readonly string[] }

/**
 * One child process. Stdout is newline-delimited JSON. The child receives a minimal safe
 * environment plus explicit `env` overrides. Stderr is kept in a bounded, redacted tail attached
 * only to failed exits so diagnostics cannot block the pipe or leak secrets.
 */
export class EngineProcess {
  readonly exited: Promise<EngineExit>
  readonly ready: Promise<void>
  onMessage: ((message: unknown) => void) | undefined
  onProtocolError: ((error: Error) => void) | undefined
  private readonly proc: ExternalProcess
  private buffer = ''
  private closed = false

  constructor(command: EngineCommand) {
    this.proc = new ExternalProcess(
      command,
      (chunk) => this.ingest(chunk),
      (error) => {
        this.closed = true
        this.onProtocolError?.(error)
      },
    )
    this.ready = this.proc.ready
    this.exited = this.proc.exited
    void this.exited.then((result) => {
      const failed =
        result.error !== undefined || (result.code !== null && result.code !== 0) || result.signal !== null
      this.flush(failed)
      this.closed = true
      if (result.error) this.onProtocolError?.(result.error)
    })
  }

  write(message: unknown): void {
    if (this.closed) throw new Error('child engine is closed')
    void this.proc.write(`${JSON.stringify(message)}\n`).catch((error) => this.onProtocolError?.(error))
  }

  async kill(): Promise<void> {
    this.closed = true
    await this.proc.kill()
  }

  private ingest(chunk: string): void {
    if (this.closed) return
    this.buffer += chunk
    for (;;) {
      const newline = this.buffer.indexOf('\n')
      if (newline < 0) return
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (!line) continue
      this.consumeLine(line)
    }
  }

  private flush(ignoreParseError: boolean): void {
    if (this.closed) {
      this.buffer = ''
      return
    }
    const line = this.buffer.trim()
    this.buffer = ''
    if (line) this.consumeLine(line, ignoreParseError)
  }

  private consumeLine(line: string, ignoreParseError = false): void {
    try {
      this.onMessage?.(JSON.parse(line) as unknown)
    } catch (error) {
      if (ignoreParseError) return
      this.onProtocolError?.(error instanceof Error ? error : new Error('child engine protocol error'))
    }
  }
}
