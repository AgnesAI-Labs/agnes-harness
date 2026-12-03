import { type ExternalCommand, ExternalProcess } from '../../subagent-sdk/src/transport.js'
export type AcpCommand = ExternalCommand

type RpcMessage = {
  jsonrpc?: '2.0'
  id?: number
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string }
}

function extractUpdateText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!content || typeof content !== 'object') return ''
  if (Array.isArray(content))
    return content
      .filter((part): part is { type: 'text'; text: string } =>
        Boolean(
          part &&
            typeof part === 'object' &&
            (part as { type?: unknown }).type === 'text' &&
            typeof (part as { text?: unknown }).text === 'string',
        ),
      )
      .map((part) => part.text)
      .join('')
  const block = content as { type?: unknown; text?: unknown }
  return block.type === 'text' && typeof block.text === 'string' ? block.text : ''
}

/** Newline-delimited JSON-RPC for one ACP agent process with a minimal safe environment and redacted failure stderr. */
export class AcpChildProcess {
  private readonly proc: ExternalProcess
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void }
  >()
  private nextId = 1
  private buffer = ''
  private onText: ((text: string, kind: 'chunk' | 'message') => void) | undefined
  private closed = false
  readonly exited: Promise<void>
  readonly ready: Promise<void>
  onExit: ((error: Error) => void) | undefined

  constructor(command: AcpCommand) {
    this.proc = new ExternalProcess(
      command,
      (chunk) => this.ingest(chunk),
      (error) => this.failAll(error),
    )
    this.ready = this.proc.ready
    this.exited = this.proc.closed
    void this.proc.exited.then(({ code, signal, error, stderr }) => {
      const failed = error !== undefined || (code !== null && code !== 0) || signal !== null
      const resolvedPending = this.flush(failed)
      this.closed = true
      const reason = signal ? `signal ${signal}` : `${code ?? 'null'}`
      const failure = error ?? new Error(`acp child exited (${reason})${stderr ? `: ${stderr}` : ''}`)
      const finalize = () => {
        this.failAll(failure)
        this.onExit?.(failure)
      }
      if (resolvedPending) queueMicrotask(finalize)
      else finalize()
    })
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('acp child is closed'))
    const id = this.nextId++
    const result = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
    })
    this.send({ jsonrpc: '2.0', id, method, params })
    return result
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params })
  }

  set onChunk(listener: ((text: string, kind: 'chunk' | 'message') => void) | undefined) {
    this.onText = listener
  }

  async kill(): Promise<void> {
    if (!this.closed) {
      this.closed = true
      this.failAll(new Error('acp child is closed'))
      // Requests are rejected before waiting for process-tree cleanup.
    }
    await this.proc.kill()
    await this.exited
  }

  private send(message: RpcMessage): void {
    if (this.closed) throw new Error('acp child is closed')
    void this.proc.write(`${JSON.stringify(message)}\n`).catch((error) => this.failAll(error))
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
      if (!this.consumeLine(line)) {
        this.buffer = ''
        return
      }
    }
  }

  private flush(ignoreParseError: boolean): boolean {
    if (this.closed) {
      this.buffer = ''
      return false
    }
    const beforePending = this.pending.size
    const line = this.buffer.trim()
    this.buffer = ''
    if (line) this.consumeLine(line, true, ignoreParseError)
    return this.pending.size < beforePending
  }

  private consumeLine(line: string, exiting = false, ignoreParseError = false): boolean {
    let message: RpcMessage
    try {
      message = JSON.parse(line) as RpcMessage
    } catch (error) {
      if (!ignoreParseError) this.failAll(error)
      return false
    }
    try {
      this.dispatch(message, exiting)
      return true
    } catch (error) {
      this.failAll(error)
      return false
    }
  }

  private dispatch(message: RpcMessage, exiting = false): void {
    if (message.id !== undefined && message.method) {
      if (!exiting && !this.closed) this.reply(message)
      return
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) pending.reject(new Error(message.error.message ?? 'acp request failed'))
      else pending.resolve(message.result ?? {})
      return
    }
    if (message.method !== 'session/update') return
    const update = (message.params as { update?: { sessionUpdate?: string; content?: unknown } })?.update
    if (update?.sessionUpdate === 'agent_message_chunk' || update?.sessionUpdate === 'agent_message') {
      const text = extractUpdateText(update.content)
      if (text) this.onText?.(text, update.sessionUpdate === 'agent_message_chunk' ? 'chunk' : 'message')
    }
  }

  private reply(message: RpcMessage): void {
    if (this.closed || message.id === undefined) return
    const id = message.id
    if (message.method === 'session/request_permission') {
      const options =
        (message.params as { options?: Array<{ optionId?: string; kind?: string }> } | undefined)?.options ??
        []
      const reject = options.find(
        (option): option is { optionId: string; kind?: string } =>
          typeof option.optionId === 'string' && option.kind?.includes('reject') === true,
      )
      this.send(
        reject
          ? { jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId: reject.optionId } } }
          : { jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } },
      )
      return
    }
    this.send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } })
  }

  private failAll(error: unknown): void {
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
  }
}
