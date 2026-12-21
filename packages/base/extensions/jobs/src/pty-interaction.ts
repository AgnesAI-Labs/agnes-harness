import { stripVTControlCharacters } from 'node:util'
import type { ProcessOutput, SandboxProcess } from '@agnes/extension-api'
import { processStatus } from '../../tools-core/src/guards/output.js'
import type { ShellJobView } from './child-jobs.js'

const QUIET_MS = 40
const MAX_WAIT_MS = 1000
const PREVIEW = 2048

/** Terminal bytes have no application command IDs. Associate observations with the last write
 * boundary and keep historical transcript bytes separate from that input's output window. */
export class PtyInteraction {
  private inputSeq = 0
  private inputToolUseId: string | undefined
  private delivery: 'none' | 'pending' | 'written' | 'failed' = 'none'
  private eofInput = false
  private eof = false
  private exited = false
  private sending = false
  private lastOutput: number | undefined
  private revision = 0
  private observedRevision = -1
  private stdout = ''
  private stderr = ''
  private truncated = false
  private readonly listeners = new Set<() => void>()

  private handle?: SandboxProcess

  constructor(handle: SandboxProcess) {
    this.handle = handle
    void handle.ptyOutputEnded?.then(() => {
      this.eof = true
      this.notify()
    })
    void handle.exited.then(() => {
      this.exited = true
      delete this.handle
      this.notify()
    })
  }

  private notify() {
    for (const listener of this.listeners) listener()
  }

  output({ stream, text }: ProcessOutput) {
    if (!text) return
    const next = this[stream] + text
    this.truncated ||= next.length > PREVIEW
    const start = Math.max(0, next.length - PREVIEW)
    this[stream] = next.slice(start > 0 && /[\uDC00-\uDFFF]/.test(next.charAt(start)) ? start + 1 : start)
    this.lastOutput = Date.now()
    this.revision++
    this.notify()
  }

  private prompt() {
    // Quiescence alone could be a silent build. Only a prompt-shaped terminal line suggests input.
    const line =
      stripVTControlCharacters(this.stdout)
        .split(/[\r\n]/)
        .at(-1) ?? ''
    return /(?:[$#>%?:]|\[[yn]\/[yn]\])[ \t]*$/i.test(line)
  }

  private async settle(ms: number, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const deadline = Date.now() + Math.min(ms, MAX_WAIT_MS)
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      const done = () => {
        clearTimeout(timer)
        this.listeners.delete(check)
        signal?.removeEventListener('abort', done)
        if (signal?.aborted) reject(signal.reason)
        else resolve()
      }
      const check = () => {
        clearTimeout(timer)
        const now = Date.now()
        let wait = deadline - now
        if (this.eof || this.exited || this.delivery === 'failed' || wait <= 0) return done()
        if (
          this.delivery !== 'pending' &&
          this.lastOutput !== undefined &&
          (this.observedRevision !== this.revision || this.prompt())
        )
          wait = Math.min(wait, this.lastOutput + QUIET_MS - now)
        if (wait <= 0) done()
        else timer = setTimeout(check, wait)
      }
      this.listeners.add(check)
      signal?.addEventListener('abort', done, { once: true })
      check()
    })
    this.observedRevision = this.revision
  }

  private receipt(view: ShellJobView) {
    const state = this.exited
      ? 'exited'
      : this.eof
        ? 'eof'
        : this.lastOutput !== undefined && Date.now() - this.lastOutput >= QUIET_MS && this.prompt()
          ? 'awaiting_input'
          : 'running'
    return {
      jobId: view.id,
      status: view.status,
      inputSeq: this.inputSeq,
      ...(this.inputToolUseId ? { inputToolUseId: this.inputToolUseId } : {}),
      state,
      ...processStatus(view.code, view.signal),
      delivery: this.delivery,
      eofInput: this.eofInput,
      outputAfterInput: {
        inputSeq: this.inputSeq,
        stdout: this.stdout,
        stderr: this.stderr,
        truncated: this.truncated,
      },
    }
  }

  async read(view: ShellJobView, waitMs: number, signal?: AbortSignal) {
    await this.settle(waitMs, signal)
    return this.receipt(view)
  }

  async send(
    view: ShellJobView,
    text: string,
    waitMs: number | undefined,
    toolUseId?: string,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted()
    if (this.sending || this.delivery === 'pending')
      throw new Error('PTY input is pending; read the terminal before sending more input')
    const handle = this.handle
    if (this.eof || !handle) throw new Error('PTY input is closed')
    this.sending = true
    this.inputSeq++
    this.inputToolUseId = toolUseId
    this.eofInput = text === '\x04'
    this.delivery = 'pending'
    this.stdout = this.stderr = ''
    this.lastOutput = undefined
    this.truncated = false
    try {
      const writing = Promise.resolve().then(() => {
        signal?.throwIfAborted()
        return handle.write(text)
      })
      void writing.then(
        () => {
          this.delivery = 'written'
          this.notify()
        },
        () => {
          this.delivery = 'failed'
          this.notify()
        },
      )
      // The human control service acknowledges actual write completion and propagates failures.
      if (waitMs === undefined) {
        await writing
        return this.receipt(view)
      }
      // Even a blocked write returns a pending receipt by the deadline. Never replay uncertain input.
      return await this.read(view, waitMs, signal)
    } finally {
      this.sending = false
    }
  }
}
