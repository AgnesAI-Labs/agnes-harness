// A scripted OpenAI-compatible model gateway for the #31 cloud-workspace evaluation. No real model.
//
// The prompt names a script with `[[script:NAME]]`. The gateway picks the step from the request alone
// (the number of assistant messages already in it), so a retried or replayed request gets the same
// answer and the gateway needs no session state. Every answer carries an `X-Oneapi-Request-Id` header,
// a fresh id per HTTP request, like the LLMSG gateway; each request is written to the bill log
// (`bill.jsonl`): request id, script, step, status, the token counts the gateway billed, and whether
// the client went away before the answer was complete.
//
// Steps: `{ shell: "cmd" }` asks for one `shell` tool call, `{ text: "..." }` ends the turn,
// `{ quota: true }` answers 403 with the llm.sg insufficient-balance text. `delayMs` holds the answer
// back (a slow model), `streamMs` spreads the streamed answer over that long.
import { appendFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export type Step = {
  shell?: string
  text?: string
  quota?: boolean
  delayMs?: number
  streamMs?: number
}
export type Scripts = Record<string, Step[]>

export type BillRow = {
  ts: string
  /** From the path `/r/<runId>/...` (lib/stack.ts); null when the caller used a plain base URL. */
  runId: string | null
  requestId: string
  script: string | null
  step: number
  status: number
  promptTokens: number
  completionTokens: number
  /** The client closed the connection before the last byte was written. */
  clientGone: boolean
}

type Message = { role?: string; content?: unknown }

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (Array.isArray(content))
    return content
      .map((part) => (typeof part === 'object' && part && 'text' in part ? String(part.text) : ''))
      .join('')
  return ''
}

export function chooseStep(
  messages: Message[],
  scripts: Scripts,
): { script: string | null; step: number; answer: Step } {
  let script: string | null = null
  for (const message of messages) {
    if (message.role !== 'user') continue
    const match = /\[\[script:([a-z0-9_-]+)\]\]/i.exec(textOf(message.content))
    if (match) script = match[1] as string
  }
  // Steps count from the last user message that names a script: a later prompt of the same session
  // starts its script again.
  let lastUser = -1
  messages.forEach((message, index) => {
    if (message.role === 'user' && /\[\[script:/.test(textOf(message.content))) lastUser = index
  })
  const step = messages.slice(lastUser + 1).filter((message) => message.role === 'assistant').length
  const steps = script ? scripts[script] : undefined
  if (!steps) return { script, step, answer: { text: 'no script' } }
  return { script, step, answer: steps[Math.min(step, steps.length - 1)] as Step }
}

const estimate = (value: unknown) => Math.max(1, Math.ceil(JSON.stringify(value ?? '').length / 4))

export async function startStubGateway(opts: {
  port?: number
  billFile: string
  scripts: Scripts
  model?: string
}): Promise<{ port: number; url: string; requests(): number; close(): Promise<void> }> {
  const model = opts.model ?? 'stub-model'
  let counter = 0
  const sockets = new Set<import('node:net').Socket>()
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      void answer(req, res, Buffer.concat(chunks).toString('utf8'))
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  const answer = async (req: http.IncomingMessage, res: http.ServerResponse, body: string) => {
    const path = new URL(req.url ?? '/', 'http://stub').pathname
    if (req.method === 'GET' && path.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model' }] }))
      return
    }
    if (req.method !== 'POST' || !path.endsWith('/chat/completions')) {
      res.writeHead(404).end()
      return
    }
    counter += 1
    const requestId = `stubreq-${Date.now().toString(36)}-${counter}`
    let parsed: { messages?: Message[]; stream?: boolean }
    try {
      parsed = JSON.parse(body) as typeof parsed
    } catch {
      res.writeHead(400).end()
      return
    }
    const messages = parsed.messages ?? []
    const { script, step, answer: chosen } = chooseStep(messages, opts.scripts)
    const runId = /\/r\/([^/]+)\//.exec(path)?.[1] ?? null
    let clientGone = false
    res.on('close', () => {
      if (!res.writableFinished) clientGone = true
    })
    const promptTokens = estimate(messages)
    const bill = (status: number, completionTokens: number) => {
      const row: BillRow = {
        ts: new Date().toISOString(),
        runId,
        requestId,
        script,
        step,
        status,
        promptTokens,
        completionTokens,
        clientGone,
      }
      appendFileSync(opts.billFile, `${JSON.stringify(row)}\n`)
    }
    if (chosen.delayMs) await new Promise((wake) => setTimeout(wake, chosen.delayMs))
    if (chosen.quota) {
      res.writeHead(403, { 'content-type': 'application/json', 'x-oneapi-request-id': requestId })
      res.end(
        JSON.stringify({
          error: {
            message: '用户额度不足, 剩余额度: $0.000000',
            type: 'insufficient_user_quota',
            code: 'insufficient_user_quota',
          },
        }),
      )
      bill(403, 0)
      return
    }
    const id = `chatcmpl-${counter}`
    const created = Math.floor(Date.now() / 1000)
    const toolCall = chosen.shell
      ? {
          index: 0,
          id: `call_${counter}`,
          type: 'function',
          function: { name: 'shell', arguments: JSON.stringify({ command: chosen.shell }) },
        }
      : undefined
    const text = chosen.text ?? ''
    const completionTokens = estimate(toolCall ?? text)
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    }
    const finish = toolCall ? 'tool_calls' : 'stop'
    if (!parsed.stream) {
      res.writeHead(200, { 'content-type': 'application/json', 'x-oneapi-request-id': requestId })
      res.end(
        JSON.stringify({
          id,
          object: 'chat.completion',
          created,
          model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: text || null,
                ...(toolCall ? { tool_calls: [toolCall] } : {}),
              },
              finish_reason: finish,
            },
          ],
          usage,
        }),
      )
      bill(200, completionTokens)
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'x-oneapi-request-id': requestId,
    })
    const chunk = (delta: object, finishReason: string | null, extra: object = {}) =>
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finishReason }], ...extra })}\n\n`
    const parts: string[] = [chunk({ role: 'assistant', content: '' }, null)]
    if (toolCall) parts.push(chunk({ tool_calls: [toolCall] }, null))
    else for (const piece of text.match(/.{1,16}/gsu) ?? ['']) parts.push(chunk({ content: piece }, null))
    parts.push(chunk({}, finish))
    parts.push(
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`,
    )
    parts.push('data: [DONE]\n\n')
    const gap = chosen.streamMs ? chosen.streamMs / parts.length : 0
    for (const part of parts) {
      if (clientGone) break
      res.write(part)
      if (gap) await new Promise((wake) => setTimeout(wake, gap))
    }
    res.end()
    bill(200, completionTokens)
  }

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    url: `http://127.0.0.1:${port}/v1`,
    requests: () => counter,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
