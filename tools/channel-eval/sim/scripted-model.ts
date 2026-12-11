// Scripted offline model for the no-model protocol replays of evaluation item #30.
//
// A loopback OpenAI-compatible endpoint (POST /v1/chat/completions, streaming). It is not a model: the
// reply is a fixed function of the newest user message, so a routing error cannot hide behind a fluent answer.
//
// Directives in the newest user message:
//   #ECHO <token>                    reply "ACK <token>" (one line per #ECHO of the turn)
//   #ACT <token>                     call the shell tool with `echo <token> >> effects.log` (needs approval),
//                                    then reply "DONE <token>" or, when the call was refused, "REFUSED <token>"
//   #HIST <token> <startISO> <endISO>  call channel_read_history and follow nextCursor to the end, then
//                                    reply "HIST <token> calls=<n> messages=<m>"
//   #THREAD <token> <threadId>       the same with channel_read_thread
// A request without tools (title or summary side call) gets a fixed JSON title.

import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'

type Message = {
  role: string
  content?: unknown
  tool_calls?: { id: string; function: { name: string; arguments: string } }[]
  tool_call_id?: string
}

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) =>
      part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? ((part as { text: string }).text as string)
        : '',
    )
    .join('\n')
}

// AGH hands tool output to the model inside an <untrusted id=".." bytes="..">…</untrusted id=".."> envelope.
const unwrap = (text: string): string => {
  const match = /^\s*<untrusted id="[^"]*" bytes="\d+">([\s\S]*)<\/untrusted id="[^"]*">\s*$/.exec(text)
  return match ? (match[1] as string) : text
}

const DIRECTIVE = /#(ECHO|ACT|HIST|THREAD)\s+(\S+)(?:[ \t]+(\S+))?(?:[ \t]+(\S+))?/

export type ScriptedReply =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; args: Record<string, unknown> }

/** The reply for one request. Pure, so the replay checker can restate what the script would do. */
export function scriptedReply(messages: Message[], toolNames: string[]): ScriptedReply {
  if (toolNames.length === 0) return { kind: 'text', text: '{"title":"channel replay","keywords":[]}' }
  // The current turn is the newest run of consecutive user messages (several queued channel inputs may be
  // handed over together) plus the tool calls and results after it.
  const lastUser = messages.findLastIndex((message) => message.role === 'user')
  let firstUser = lastUser
  while (firstUser > 0 && messages[firstUser - 1]?.role === 'user') firstUser -= 1
  const userText =
    lastUser < 0
      ? ''
      : messages
          .slice(firstUser, lastUser + 1)
          .map((message) => textOf(message.content))
          .join('\n')
  const all = [...userText.matchAll(new RegExp(DIRECTIVE.source, 'g'))]
  if (all.length === 0) return { kind: 'text', text: 'OK' }
  // Every #ECHO of the turn is acknowledged; of the other directives the newest one is carried out.
  const acks = all.filter((match) => match[1] === 'ECHO').map((match) => `ACK ${match[2]}`)
  const match = all.findLast((row) => row[1] !== 'ECHO')
  if (!match) return { kind: 'text', text: acks.join('\n') }
  const withAcks = (text: string) => [...acks, text].join('\n')
  const [, verb, token, a, b] = match
  const after = messages.slice(lastUser + 1)
  const results = after.filter((message) => message.role === 'tool')
  if (verb === 'ACT') {
    if (results.length === 0) {
      const name = toolNames.includes('shell') ? 'shell' : toolNames.includes('bash') ? 'bash' : 'shell'
      return { kind: 'tool', name, args: { command: `echo ${token} >> effects.log` } }
    }
    const result = unwrap(textOf(results.at(-1)?.content))
    const refused = /denied|rejected|refused|not approved|拒绝|未批准|declin|expired|cancel/i.test(result)
    return { kind: 'text', text: withAcks(`${refused ? 'REFUSED' : 'DONE'} ${token}`) }
  }
  const tool = verb === 'HIST' ? 'channel_read_history' : 'channel_read_thread'
  const base: Record<string, unknown> = verb === 'HIST' ? { start: a, end: b } : { threadId: a }
  if (results.length === 0) return { kind: 'tool', name: tool, args: base }
  let last: Record<string, unknown> = {}
  try {
    last = JSON.parse(unwrap(textOf(results.at(-1)?.content))) as Record<string, unknown>
  } catch {
    last = {}
  }
  let count = 0
  for (const result of results) {
    try {
      const page = JSON.parse(unwrap(textOf(result.content))) as { messages?: unknown[] }
      count += Array.isArray(page.messages) ? page.messages.length : 0
    } catch {
      // an error result counts no messages
    }
  }
  if (typeof last.nextCursor === 'string' && last.nextCursor && results.length < 40) {
    return {
      kind: 'tool',
      name: tool,
      args: {
        ...(typeof last.attachmentId === 'string' ? { attachmentId: last.attachmentId } : {}),
        ...(verb === 'HIST'
          ? { start: last.start ?? a, end: last.end ?? b }
          : { threadId: last.threadId ?? a }),
        cursor: last.nextCursor,
      },
    }
  }
  const code = typeof last.code === 'string' ? ` error=${last.code}` : ''
  const truncated = last.truncated === true ? ' truncated=1' : ''
  return {
    kind: 'text',
    text: withAcks(`${verb} ${token} calls=${results.length} messages=${count}${truncated}${code}`),
  }
}

export async function startScriptedModel(options: { port: number; model: string; logFile?: string }) {
  let requests = 0
  const server = createServer(async (request, response) => {
    if (request.method === 'GET' && request.url?.endsWith('/models')) {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ data: [{ id: options.model }] }))
      return
    }
    if (request.method !== 'POST' || !request.url?.endsWith('/chat/completions')) {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    let body: { model?: string; messages?: Message[]; tools?: { function?: { name?: string } }[] }
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      response.writeHead(400).end('invalid request')
      return
    }
    requests += 1
    const toolNames = (body.tools ?? []).flatMap((tool) =>
      typeof tool?.function?.name === 'string' ? [tool.function.name] : [],
    )
    const reply = scriptedReply(body.messages ?? [], toolNames)
    if (options.logFile)
      appendFileSync(
        options.logFile,
        `${JSON.stringify({
          at: Date.now(),
          n: requests,
          tools: toolNames.length,
          hasChannelTools: toolNames.filter((name) => name.startsWith('channel_')),
          // The tail of the request as the model saw it: role and the first 400 characters.
          tail: (body.messages ?? []).slice(-4).map((message) => ({
            role: message.role,
            text: textOf(message.content).slice(0, 400),
            ...(message.tool_calls ? { toolCalls: message.tool_calls.map((call) => call.function.name) } : {}),
          })),
          reply,
        })}\n`,
      )
    const event = {
      id: `scripted-${requests}`,
      object: 'chat.completion.chunk',
      created: 0,
      model: body.model ?? options.model,
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const delta =
      reply.kind === 'tool'
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `scripted-call-${requests}`,
                type: 'function',
                function: { name: reply.name, arguments: JSON.stringify(reply.args) },
              },
            ],
          }
        : { role: 'assistant', content: reply.text }
    response.write(
      `data: ${JSON.stringify({ ...event, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
    )
    response.end(
      `data: ${JSON.stringify({
        ...event,
        choices: [{ index: 0, delta: {}, finish_reason: reply.kind === 'tool' ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      })}\n\ndata: [DONE]\n\n`,
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, '127.0.0.1', resolve)
  })
  return {
    baseUrl: `http://127.0.0.1:${options.port}/v1`,
    requests: () => requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
