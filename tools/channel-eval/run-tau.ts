// τ²-bench through the channel (evaluation item #30, TC-30-01). Real agent, real model: kept apart from the
// no-model protocol replays.
//
// Upstream τ²-bench (orchestrator, telecom environment, user simulator, evaluator) runs unmodified inside a
// container (tau/Dockerfile, tau/tau_server.py wrap upstream's gym interface). This driver plays the agent
// seat with AGH: every user turn is delivered as a direct-message event through the local IM simulator to a
// session bound to that chat, AGH's reply is read back from the simulator, and the agent's tool calls reach
// the upstream environment through a small command in the workspace (`node tool.mjs <name> '<json>'`).
//
//   node --import tsx tools/channel-eval/run-tau.ts --arm b --port 4850 --env http://127.0.0.1:4853 \
//     --config <run-config.json> --dir <short run dir> --out <out dir> --budget-usd 1.9 [--only 0,1]
//
// Ports: <port> simulator, <port>+1 usage proxy (budget), <port>+2 driver endpoint (tool calls from the
// workspace command; model calls of the user simulator, which get the key added here so that the key never
// enters the container). The API key is read from the environment variable the run config names.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { startUsageProxy, summarizeUsage } from '../rsi-eval/usage-proxy.ts'
import { Host, INSTANCE_ID, sleep, until } from './lib/host.ts'
import { startSimulator } from './sim/simulator.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const { values } = parseArgs({
  options: {
    arm: { type: 'string', default: 'b' },
    port: { type: 'string', default: '4850' },
    env: { type: 'string' },
    config: { type: 'string' },
    dir: { type: 'string' },
    out: { type: 'string' },
    'budget-usd': { type: 'string', default: '1.9' },
    only: { type: 'string' },
    'max-turns': { type: 'string', default: '30' },
    'max-tools': { type: 'string', default: '60' },
    'turn-timeout-sec': { type: 'string', default: '420' },
    bind: { type: 'string', default: '127.0.0.1' },
  },
})
if (!values.env || !values.config || !values.dir || !values.out) throw new Error('--env --config --dir --out are required')
const arm = values.arm as string
const port = Number(values.port)
const out = values.out
mkdirSync(out, { recursive: true })
const cfg = JSON.parse(readFileSync(values.config, 'utf8')) as {
  provider: string
  api: string
  upstream: string
  model: string
  keyEnv: string
  prices: { input: number; output: number; cacheRead: number; cacheWrite: number }
  contextWindow: number
  maxOutputTokens: number
}
const key = process.env[cfg.keyEnv]?.trim()
if (!key) throw new Error(`environment variable ${cfg.keyEnv} is not set`)
const manifest = JSON.parse(readFileSync(join(HERE, 'manifests', 'tau2.json'), 'utf8')) as {
  commit: string
  tasks: string[]
}
const only = values.only ? new Set(values.only.split(',').map(Number)) : undefined
const budget = Number(values['budget-usd'])
const OWNER = 'ou_owner_01'
// The container authenticates to the driver endpoint with this one-run token; the real key is added here.
const FORWARD_TOKEN = randomBytes(18).toString('hex')
const AGENT_RUN = `tau-${arm}-agent`
const USER_RUN = `tau-${arm}-user`
const started = Date.now()
const log = (text: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(0)}s] ${text}`)

const usageLog = join(out, `usage-${arm}.jsonl`)
const proxy = await startUsageProxy({ upstream: cfg.upstream, port: port + 1, logFile: usageLog, redact: [key] })
function spent() {
  if (!existsSync(usageLog)) return { costUsd: 0, byRun: {} as Record<string, unknown> }
  const rows = readFileSync(usageLog, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
  const byRun = summarizeUsage(rows, cfg.prices)
  let costUsd = 0
  for (const entry of byRun.values()) costUsd += entry.costUsd
  return { costUsd, byRun: Object.fromEntries(byRun) }
}

async function env(path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${values.env}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const payload = (await response.json()) as Record<string, unknown>
  if (!response.ok) throw new Error(`tau environment ${path}: ${String(payload.error)}`)
  return payload
}

// ---- driver endpoint: tool calls from the workspace command, model calls of the user simulator ----------
type Current = { toolCalls: { name: string; arguments: unknown; result: string }[]; terminated?: Record<string, unknown> }
let current: Current | undefined
const maxTools = Number(values['max-tools'])
const endpoint = createServer(async (request, response) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const raw = Buffer.concat(chunks)
  if (request.method === 'POST' && request.url === '/tool') {
    let text: string
    try {
      const call = JSON.parse(raw.toString('utf8')) as { name: string; arguments: unknown }
      if (!current) text = 'Error: no conversation is open.'
      else if (current.terminated) text = 'Error: the conversation has ended.'
      else if (current.toolCalls.length >= maxTools) text = 'Error: tool call limit reached for this conversation.'
      else if (call.name === 'done') text = 'Error: unknown tool done'
      else {
        const result = await env('/step', { action: JSON.stringify({ name: call.name, arguments: call.arguments ?? {} }) })
        text = String(result.observation ?? '')
        if (result.terminated) current.terminated = result
        current.toolCalls.push({ name: call.name, arguments: call.arguments, result: text.slice(0, 2000) })
      }
    } catch (error) {
      text = `Error: ${error instanceof Error ? error.message : String(error)}`
    }
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    response.end(text)
    return
  }
  if (request.method === 'POST' && request.url?.startsWith('/v1/')) {
    if (request.headers.authorization !== `Bearer ${FORWARD_TOKEN}`) {
      response.writeHead(401).end('{"error":"unauthorised"}')
      return
    }
    // The user simulator's model call: add the key here and send it through the usage proxy.
    const upstream = httpRequest(
      {
        host: '127.0.0.1',
        port: port + 1,
        method: 'POST',
        path: `/run/${USER_RUN}${request.url.slice(3)}`,
        headers: {
          'content-type': 'application/json',
          'content-length': String(raw.length),
          authorization: `Bearer ${key}`,
        },
      },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, { 'content-type': reply.headers['content-type'] ?? 'application/json' })
        reply.pipe(response)
      },
    )
    upstream.on('error', () => {
      response.writeHead(502).end('{"error":"proxy unavailable"}')
    })
    upstream.end(raw)
    return
  }
  response.writeHead(404).end()
})
await new Promise<void>((resolve, reject) => {
  endpoint.once('error', reject)
  endpoint.listen(port + 2, values.bind, resolve)
})

rmSync(values.dir, { recursive: true, force: true })
const host = new Host(values.dir, key)
const sim = await startSimulator({ port, logFile: join(out, `sim-${arm}.jsonl`) })
const results: Record<string, unknown>[] = []
let stoppedForBudget = false
let exitCode = 0
try {
  await host.init({
    route: cfg.provider,
    api: cfg.api,
    baseUrl: `http://127.0.0.1:${port + 1}/run/${AGENT_RUN}`,
    model: cfg.model,
    prices: cfg.prices,
    contextWindow: cfg.contextWindow,
    maxTokens: cfg.maxOutputTokens,
  })
  host.writePlugin(sim.baseUrl, [
    { id: INSTANCE_ID, workspace: host.ws, agent: 'default', credentialRefs: {}, allowFrom: [OWNER], requireMention: true, unboundPolicy: 'guide' },
  ])
  writeFileSync(
    join(host.ws, 'tool.mjs'),
    [
      '// Calls one tool of the support system: node tool.mjs <tool_name> \'<JSON arguments>\'',
      'const [name, args = "{}"] = process.argv.slice(2)',
      'let parsed',
      'try { parsed = JSON.parse(args) } catch { console.log("Error: the arguments must be one JSON object"); process.exit(0) }',
      `const response = await fetch("http://127.0.0.1:${port + 2}/tool", { method: "POST", body: JSON.stringify({ name, arguments: parsed }) })`,
      'console.log(await response.text())',
      '',
    ].join('\n'),
  )
  await host.start()
  const client = await host.connect()
  await client.workspace.add(host.ws)
  await host.installPlugin()
  await until(() => sim.connected(), 'adapter long connection', 120_000)
  log('daemon up, adapter connected')

  for (const [index, taskId] of manifest.tasks.entries()) {
    if (only && !only.has(index)) continue
    const before = spent().costUsd
    if (before >= budget) {
      stoppedForBudget = true
      log(`STOPPED: $${before.toFixed(3)} spent, the budget of this arm is $${budget}`)
      break
    }
    const taskStarted = Date.now()
    const record: Record<string, unknown> = { index, id: taskId, arm }
    const transcript: { role: string; text: string; at: number }[] = []
    current = { toolCalls: [] }
    try {
      const opened = await env('/reset', {
        task_id: taskId,
        user_llm: `openai/${cfg.model}`,
        user_llm_args: { api_base: `http://host.docker.internal:${port + 2}/v1`, api_key: FORWARD_TOKEN, temperature: 0 },
        max_steps: 200,
      })
      // Upstream's policy and tool list are written into the run workspace at run time; nothing of it is kept in the kit.
      writeFileSync(join(host.ws, 'POLICY.md'), String(opened.policy))
      const tools = (opened.tools as { function?: { name?: string } }[]).filter((tool) => tool.function?.name !== 'done')
      writeFileSync(join(host.ws, 'TOOLS.md'), `# Tools\n\nCall: node tool.mjs <tool_name> '<JSON arguments>'\n\n\`\`\`json\n${JSON.stringify(tools, null, 1)}\n\`\`\`\n`)
      const chatId = `oc_tau_${arm}_${index}`
      const chatName = `tau-${arm}-${index}`
      sim.addChat({ chat_id: chatId, name: chatName, chat_mode: 'p2p', p2p_open_id: OWNER })
      const session = await client.session.new({
        cwd: host.ws,
        sessionKey: `tau-${arm}-${index}`,
        permission: 'full-access',
        systemPromptAppend: [
          'You are the customer service agent of a telecom company. The person writing to you in this chat is a customer.',
          'Before your first reply, read ./POLICY.md completely and follow it for the whole conversation.',
          "Your tools are listed in ./TOOLS.md. Call a tool with the shell command: node tool.mjs <tool_name> '<JSON arguments>' and use its output. Do not use any other source of customer or account data, and do not edit files.",
          'Actions on the customer\'s own phone are done by the customer: tell them exactly what to do, one step at a time, and ask what they see.',
          'Each of your turns ends with exactly one plain-text message to the customer.',
        ].join('\n'),
      } as never)
      await session.setModel({ slot: 'primary', route: cfg.provider, model: cfg.model } as never)
      // The chat is the only surface of this session, as in the protocol replays.
      await session.detach().catch(() => undefined)
      record.sessionId = session.id
      let n = 0
      const post = (text: string) => {
        n += 1
        sim.userMessage({
          event_id: `ev_tau_${arm}_${index}_${n}`,
          message_id: `om_tau_${arm}_${index}_${n}`,
          chat_id: chatId,
          open_id: OWNER,
          text,
          create_time: String(Date.now()),
        })
      }
      // Pairing: the chat has to be seen once before a session can be bound to it.
      post('hello')
      const target = await until(async () => (await host.channelInstance(session.id))?.targets.find((row) => !row.unavailable && row.label === chatName), 'chat target', 60_000)
      // Concise: the chat carries the agent's text only (no tool status lines); that text is what the customer reads.
      await host.bind(session.id, target.id, `tau-bind-${arm}-${index}`, 'concise')
      await sleep(1500)

      let observation = String(opened.observation ?? '')
      let turns = 0
      let final: Record<string, unknown> | undefined
      let reason = 'user-ended'
      const turnTimeout = Number(values['turn-timeout-sec']) * 1000
      while (!final) {
        const userText = observation
          .split('\n')
          .filter((line) => line.startsWith('user: '))
          .map((line) => line.slice(6))
          .join('\n') || observation
        transcript.push({ role: 'user', text: userText, at: Date.now() })
        turns += 1
        const botMark = sim.botMessages().length
        const ledgerMark = host.ledger(session.id).at(-1)?.seq ?? 0
        post(userText)
        let timedOut = false
        await until(
          () => host.ledger(session.id).some((row) => row.seq > ledgerMark && row.type === 'turn/end') || Boolean(current?.terminated),
          'turn end',
          turnTimeout,
          500,
        ).catch(() => {
          timedOut = true
        })
        await sleep(2500)
        const reply = sim
          .botMessages()
          .slice(botMark)
          .filter((message) => message.chat_id === chatId && message.msg_type === 'text')
          .map((message) => {
            try {
              return String(JSON.parse(message.body.content).text ?? '')
            } catch {
              return message.body.content
            }
          })
          .join('\n\n')
          .trim()
        transcript.push({ role: 'agent', text: reply, at: Date.now() })
        if (current.terminated) {
          final = current.terminated
          reason = 'ended-during-tool-call'
          break
        }
        const overBudget = spent().costUsd >= budget
        if (timedOut || turns >= Number(values['max-turns']) || overBudget || !reply) {
          reason = timedOut ? 'turn-timeout' : overBudget ? 'budget' : !reply ? 'empty-reply' : 'max-turns'
          if (overBudget) stoppedForBudget = true
          if (timedOut) await (await client.session.attach(session.id, { filter: { acpUpdates: false } } as never)).cancel().catch(() => undefined)
          final = await env('/step', { action: JSON.stringify({ name: 'done', arguments: {} }) })
          break
        }
        const next = await env('/step', { action: reply })
        if (next.terminated) final = next
        else observation = String(next.observation ?? '')
      }
      const rewardInfo = final.reward_info as { reward?: number } | null
      record.reward = typeof final.reward === 'number' ? final.reward : (rewardInfo?.reward ?? 0)
      record.endReason = reason
      record.userTurns = turns
      record.toolCalls = current.toolCalls.length
      record.rewardInfo = rewardInfo
      writeFileSync(
        join(out, `tau-${arm}-${index}.json`),
        `${JSON.stringify({ ...record, transcript, toolCalls: current.toolCalls, simulationRun: final.simulation_run }, null, 1)}\n`,
      )
    } catch (error) {
      record.error = error instanceof Error ? error.message : String(error)
      record.endReason = 'infrastructure'
    }
    record.seconds = Math.round((Date.now() - taskStarted) / 1000)
    record.costUsd = Number((spent().costUsd - before).toFixed(4))
    results.push(record)
    log(`${index} ${taskId} reward=${String(record.reward)} end=${String(record.endReason)} turns=${String(record.userTurns)} tools=${String(record.toolCalls)} $${String(record.costUsd)}${record.error ? ` ERROR ${String(record.error)}` : ''}`)
    current = undefined
    writeFileSync(join(out, `tau-${arm}.json`), `${JSON.stringify({ arm, commit: manifest.commit, model: cfg.model, stoppedForBudget, usage: spent(), tasks: results }, null, 1)}\n`)
    if (stoppedForBudget) break
  }
  writeFileSync(join(out, `tau-${arm}.json`), `${JSON.stringify({ arm, commit: manifest.commit, model: cfg.model, stoppedForBudget, usage: spent(), tasks: results }, null, 1)}\n`)
  log(`done: $${spent().costUsd.toFixed(4)} spent`)
} catch (error) {
  console.error('RUN FAILED', error)
  exitCode = 1
} finally {
  await host.stop().catch(() => {})
  await sim.close()
  await proxy.close().catch(() => {})
  endpoint.closeAllConnections()
  endpoint.close()
  rmSync(host.dir, { recursive: true, force: true })
}
process.exit(exitCode)
