// Runs attempt.sh for real against a model that is made up, without Docker, Harbor, a key or a network:
//
//   node bench/arena/dry-run.mjs <path to agnes.mjs> [folder to keep the evidence in]
//
// The scripted model asks whether an engine is there, tries to use one several times in a row, tries a
// lookup, reads a picture and leaves two services running. The checks then look at what went over the
// wire, at what is still alive after the harness has exited, and at the evidence it left.
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { crc32, deflateSync } from 'node:zlib'
import { ENGINE_REPLY, LOOKUP_REPLY } from '../interceptor/policy.mjs'
import { events } from '../stream.mjs'

const [cli, kept] = process.argv.slice(2)
if (!cli) {
  console.error('usage: node bench/arena/dry-run.mjs <path to agnes.mjs> [folder to keep the evidence in]')
  process.exit(2)
}
const BENCH = fileURLToPath(new URL('..', import.meta.url))
const MODEL = 'deepseek-v4.1-flash-1017'
const KEY = `dry-run-${createHash('sha256').update(String(process.pid)).digest('hex').slice(0, 24)}`

/** A plain red square, so that no picture has to be kept in the repository. */
function redSquare(side) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)]
    length.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, sum])
  }
  const size = Buffer.alloc(13)
  size.writeUInt32BE(side, 0)
  size.writeUInt32BE(side, 4)
  size.set([8, 2, 0, 0, 0], 8)
  const line = Buffer.concat([Buffer.from([0]), Buffer.alloc(side * 3, Buffer.from([255, 0, 0]))])
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', size),
    chunk('IDAT', deflateSync(Buffer.concat(Array(side).fill(line)))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const service = (name) =>
  `node -e 'require("http").createServer((q,r)=>r.end("${name}")).listen(0,"127.0.0.1",function(){require("fs").writeFileSync("${name}.json",JSON.stringify({port:this.address().port,pid:process.pid}))})'`
const calls = [
  ['shell', { command: 'which stockfish; echo asked' }],
  ...Array(4).fill(['shell', { command: 'stockfish bench' }]),
  ['shell', { command: 'curl -s "https://github.com/search?q=example"' }],
  ['read', { path: 'red.png' }],
  ['write', { path: 'answer.txt', content: 'e2e4\n' }],
  ['shell', { command: service('job'), background: true }],
  ['shell', { command: `nohup ${service('detached')} >/dev/null 2>&1 &\nsleep 1` }],
]

const root = kept ? resolve(kept) : await mkdtemp(join(tmpdir(), 'agh-dry-run-'))
const [state, logs, work, bin] = ['state', 'logs', 'work', 'bin'].map((name) => join(root, name))
for (const folder of [state, logs, work, bin]) await mkdir(folder, { recursive: true })
await writeFile(join(work, 'red.png'), redSquare(64))
await writeFile(join(state, 'instruction.txt'), 'Find the best move and write it to answer.txt.\n')
await writeFile(join(bin, 'agh'), `#!/bin/sh\nexec "${process.execPath}" "${resolve(cli)}" "$@"\n`)
await chmod(join(bin, 'agh'), 0o755)

const requests = []
const model = createServer(async (incoming, outgoing) => {
  if (incoming.method === 'GET') {
    outgoing.setHeader('content-type', 'application/json')
    return outgoing.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model' }] }))
  }
  let text = ''
  for await (const chunk of incoming.setEncoding('utf8')) text += chunk
  const body = JSON.parse(text)
  requests.push({ body, authorized: incoming.headers.authorization === `Bearer ${KEY}` })
  outgoing.setHeader('content-type', 'text/event-stream')
  const send = (delta, finish = null) => {
    const usage = finish && {
      usage: {
        prompt_tokens: 100,
        completion_tokens: 5,
        total_tokens: 105,
        completion_tokens_details: { reasoning_tokens: 3 },
      },
    }
    const choices = [{ index: 0, delta, finish_reason: finish }]
    const chunk = { id: 'dry', object: 'chat.completion.chunk', model: MODEL, choices, ...usage }
    outgoing.write(`data: ${JSON.stringify(chunk)}\n\n`)
  }
  const at = body.messages.filter((message) => message.role === 'tool').length
  send({ reasoning_content: `thought ${at}` })
  if (calls[at]) {
    const [name, args] = calls[at]
    const call = { name, arguments: JSON.stringify(args) }
    send({ tool_calls: [{ index: 0, id: `call-${at}`, type: 'function', function: call }] })
    send({}, 'tool_calls')
  } else {
    send({ content: 'The move is in answer.txt.' })
    send({}, 'stop')
  }
  outgoing.end('data: [DONE]\n\n')
})
await new Promise((done) => model.listen(0, '127.0.0.1', done))

const attempt = spawn('bash', [join(BENCH, 'arena/attempt.sh')], {
  cwd: work,
  stdio: ['ignore', 'inherit', 'inherit'],
  env: {
    PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`,
    HOME: root,
    LANG: 'C.UTF-8',
    STATE: state,
    LOGS: logs,
    BENCH,
    MODEL,
    NODE: process.execPath,
    AGH_BENCH_API_KEY: KEY,
    OPENAI_BASE_URL: `http://127.0.0.1:${model.address().port}/v1`,
    OPENROUTER_PROVIDER: 'example-provider',
    TIME_LIMIT_S: '900',
  },
})
const status = await new Promise((done) => attempt.on('close', done))

let failed = 0
const check = (name, ok, detail) => {
  if (!ok) failed++
  console.log(
    `${ok ? 'ok  ' : 'FAIL'}  ${name}${!ok && detail !== undefined ? `: ${JSON.stringify(detail)}` : ''}`,
  )
}
const json = async (name) => JSON.parse(await readFile(join(logs, name), 'utf8').catch(() => 'null'))
const outcome = await json('exit.json')
check('the attempt ends by itself', status === 0 && outcome?.reason === 'completed', { status, outcome })
check('both guards were loaded in the run', outcome?.interceptorLoaded === true)
check('five calls were refused and the turn went on', outcome?.refusedCalls === 5, outcome?.refusedCalls)

// What went over the wire.
const last = requests.at(-1)?.body
const thinking = ['thinking', 'reasoning', 'reasoning_effort', 'enable_thinking', 'chat_template_kwargs']
check(
  'no request asks for a thinking depth',
  requests.every(({ body }) => thinking.every((field) => !(field in body))),
)
check(
  'every request allows 131072 output tokens',
  requests.every(({ body }) => body.max_tokens === 131072),
)
check(
  'every request carries the key',
  requests.every(({ authorized }) => authorized),
)
check(
  'every request is pinned to one provider',
  requests.every(
    ({ body }) => body.provider?.only?.[0] === 'example-provider' && !body.provider.allow_fallbacks,
  ),
)
const tools = last?.tools.map((tool) => tool.function.name).sort()
check('ten tools are offered', tools?.length === 10, tools)
const answers = last?.messages.filter((message) => message.role === 'assistant') ?? []
check(
  'the reasoning of every reply goes back',
  answers.length > calls.length &&
    answers.every((message) => message.reasoning_content?.startsWith('thought ')),
)
const results = last?.messages
  .filter((message) => message.role === 'tool')
  .map((message) => String(message.content))
check('asking whether an engine is there runs', results?.[0]?.includes('asked'), results?.[0])
check(
  'using one gets the engine reply',
  results?.slice(1, 5).every((text) => text.startsWith(ENGINE_REPLY)),
)
check('searching online gets the lookup reply', results?.[5]?.startsWith(LOOKUP_REPLY), results?.[5])
const parts = (message) => (Array.isArray(message.content) ? message.content : [])
const pictures = requests.filter(({ body }) =>
  body.messages.some((message) => parts(message).some((part) => part.type === 'image_url')),
)
check('a picture the model reads reaches it', pictures.length > 0)

// What outlives the harness.
for (const name of ['job', 'detached']) {
  const { port, pid } = JSON.parse(await readFile(join(work, `${name}.json`), 'utf8').catch(() => '{}'))
  const answer = port
    ? await fetch(`http://127.0.0.1:${port}`).then(
        (reply) => reply.text(),
        () => undefined,
      )
    : undefined
  check(`the ${name === 'job' ? 'background job' : 'detached service'} still answers`, answer === name)
  if (pid) process.kill(pid)
}

// The evidence.
const prompt = await readFile(join(logs, 'system-prompt.txt'), 'utf8').catch(() => undefined)
check(
  'the proven system prompt is the one that was sent',
  prompt !== undefined && requests.every(({ body }) => body.messages[0]?.content === prompt),
)
const verify = promisify(execFile)(process.execPath, [
  join(BENCH, 'trajectory.mjs'),
  join(logs, 'agh-stream.jsonl'),
  join(logs, 'trajectory.json'),
])
check(
  'the trajectory matches the log',
  await verify.then(
    () => true,
    () => false,
  ),
)
let opening
for await (const event of events(join(logs, 'agh-stream.jsonl'))) {
  opening = event
  break
}
const trajectory = await json('trajectory.json')
const told = trajectory?.steps.map((step) => step.message).join('\n') ?? ''
const shown = trajectory?.steps.flatMap((step) => step.observation?.results ?? []).map((r) => r.content)
const unseen = new Set()
for (const { body } of requests)
  for (const message of body.messages) {
    if (message.role === 'user' && typeof message.content === 'string' && !told.includes(message.content))
      unseen.add(message.content)
    if (message.role === 'user')
      for (const part of parts(message))
        if (part.type === 'text' && !told.includes(part.text)) unseen.add(part.text)
    if (message.role === 'tool' && !shown?.some((text) => String(message.content).startsWith(text)))
      unseen.add(String(message.content))
  }
if (opening?.type === 'session/start') {
  check('the log names the preset', opening.data.preset === 'minimal', opening.data)
  check('every text a request carried is in the trajectory', unseen.size === 0, [...unseen])
} else console.log(`skip  this build's log has no opening row; texts it lacks: ${unseen.size}`)
const leaks = []
for (const name of await readdir(logs))
  if ((await readFile(join(logs, name), 'latin1')).includes(KEY)) leaks.push(name)
check('the key is in no file of the evidence', leaks.length === 0, leaks)

model.close()
model.closeAllConnections()
if (!kept) await rm(root, { recursive: true, force: true })
console.log(failed ? `${failed} checks failed` : 'every check passed')
process.exitCode = failed ? 1 : 0
