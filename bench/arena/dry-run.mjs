// Runs attempt.sh for real against a model that is made up, without Docker, Harbor, a key or a network:
//
//   node bench/arena/dry-run.mjs <path to agnes.mjs> [folder to keep the evidence in]
//
// In the first run the scripted model asks whether an engine is there, tries to use one several times in
// a row, tries a lookup, reads a picture and leaves two services running. In the second it works until
// its minute is over. The checks look at what went over the wire, at what is still alive after the
// harness has exited, and at the evidence it left. Takes about two minutes. The model also deletes in bulk,
// and prints the store its key is in.
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { crc32, deflateSync, gunzipSync } from 'node:zlib'
import { ENGINE_REPLY, LOOKUP_REPLY } from '../interceptor/policy.mjs'
import { events } from '../stream.mjs'

const [cli, kept] = process.argv.slice(2)
if (!cli) {
  console.error('usage: node bench/arena/dry-run.mjs <path to agnes.mjs> [folder to keep the evidence in]')
  process.exit(2)
}
const BENCH = fileURLToPath(new URL('..', import.meta.url))
const MODEL = 'deepseek-v4.1-flash-1017'
const KEY = `dry-run-${randomBytes(12).toString('hex')}`
const base = kept ? resolve(kept) : await mkdtemp(join(tmpdir(), 'agh-dry-run-'))

let failed = 0
const check = (name, ok, detail) => {
  if (!ok) failed++
  const why = !ok && detail !== undefined ? `: ${JSON.stringify(detail)}` : ''
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${why}`)
}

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

/** The command of a small server that notes its port and answers with its name. */
// Keeps logging to stderr, as servers do.
const service = (name) =>
  `node -e 'setInterval(()=>console.error("up"),100);require("http").createServer((q,r)=>r.end("${name}")).listen(0,"127.0.0.1",function(){require("fs").writeFileSync("${name}.json",JSON.stringify({port:this.address().port,pid:process.pid}))})'`

/** An endpoint that answers the n-th step with `calls(n)`, or with text when there is none. */
async function scriptedModel(calls) {
  const requests = []
  const server = createServer(async (incoming, outgoing) => {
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
      const details = { completion_tokens_details: { reasoning_tokens: 3 } }
      const usage = { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, ...details }
      const choices = [{ index: 0, delta, finish_reason: finish }]
      const chunk = { id: 'dry', object: 'chat.completion.chunk', model: MODEL, choices }
      outgoing.write(`data: ${JSON.stringify(finish ? { ...chunk, usage } : chunk)}\n\n`)
    }
    const at = body.messages.filter((message) => message.role === 'tool').length
    const next = calls(at)
    send({ reasoning_content: `thought ${at}` })
    if (next && body.tools?.length) {
      const call = { name: next[0], arguments: JSON.stringify(next[1]) }
      send({ tool_calls: [{ index: 0, id: `call-${at}`, type: 'function', function: call }] })
      send({}, 'tool_calls')
    } else {
      send({ content: 'The move is in answer.txt.' })
      send({}, 'stop')
    }
    outgoing.end('data: [DONE]\n\n')
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  return { requests, server, address: `http://127.0.0.1:${server.address().port}/v1` }
}

/** One attempt in a home and a folder of its own, and what it left behind. */
async function attempt(name, limit, calls) {
  console.log(`-- ${name}`)
  const root = join(base, name.replaceAll(' ', '-'))
  const [state, logs, work, bin] = ['state', 'logs', 'work', 'bin'].map((folder) => join(root, folder))
  for (const folder of [state, logs, work, bin]) await mkdir(folder, { recursive: true })
  await writeFile(join(work, 'red.png'), redSquare(64))
  await writeFile(join(state, 'key'), KEY)
  await writeFile(join(state, 'instruction.txt'), 'Find the best move and write it to answer.txt.\n')
  await writeFile(join(bin, 'agh'), `#!/bin/sh\nexec "${process.execPath}" "${resolve(cli)}" "$@"\n`)
  await chmod(join(bin, 'agh'), 0o755)
  const { requests, server, address } = await scriptedModel(calls)
  const child = spawn('bash', [join(BENCH, 'arena/attempt.sh')], {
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
      OPENAI_BASE_URL: address,
      OPENROUTER_PROVIDER: 'example-provider',
      TIME_LIMIT_S: String(limit),
    },
  })
  const status = await new Promise((done) => child.on('close', done))
  server.close()
  server.closeAllConnections()
  const json = async (file) => JSON.parse(await readFile(join(logs, file), 'utf8').catch(() => 'null'))
  const run = { status, logs, work, requests, outcome: await json('exit.json') }
  return { ...run, trajectory: await json('trajectory.json') }
}

/** What holds for every attempt: how the requests were made and what the evidence proves. */
async function checkEvidence({ logs, requests, outcome, trajectory }) {
  check('both guards were loaded in the run', outcome?.interceptorLoaded === true)
  const every = (test) => requests.length > 0 && requests.every(test)
  const depth = ['thinking', 'reasoning', 'reasoning_effort', 'enable_thinking', 'chat_template_kwargs']
  check(
    'no request asks for a thinking depth',
    every(({ body }) => depth.every((field) => !(field in body))),
  )
  check(
    'every request allows 131072 output tokens',
    every(({ body }) => body.max_tokens === 131072),
  )
  check(
    'every request carries the key',
    every(({ authorized }) => authorized),
  )
  const pinned = ({ body: { provider } }) =>
    provider?.only?.[0] === 'example-provider' && provider.allow_fallbacks === false
  check('every request is pinned to one provider', every(pinned))
  const answers = requests.at(-1)?.body.messages.filter((message) => message.role === 'assistant') ?? []
  const replayed = answers.length > 0 && answers.every((one) => one.reasoning_content?.startsWith('thought '))
  check('the reasoning of every reply goes back', replayed)

  const prompt = await readFile(join(logs, 'system-prompt.txt'), 'utf8').catch(() => undefined)
  const sent = every(({ body }) => body.messages[0]?.content === prompt)
  check('the proven system prompt is the one that was sent', prompt !== undefined && sent)
  const files = [join(logs, 'agh-stream.jsonl'), join(logs, 'trajectory.json')]
  const verified = promisify(execFile)(process.execPath, [join(BENCH, 'trajectory.mjs'), ...files])
  check(
    'the trajectory matches the log',
    await verified.then(
      () => true,
      () => false,
    ),
  )
  let opening
  for await (const event of events(files[0], true)) {
    opening = event
    break
  }
  check('the log opens with the preset and the build', opening?.data?.preset === 'minimal', opening?.type)
  const unseen = missingTexts(requests, trajectory?.steps ?? [])
  check('every text a request carried is in the trajectory', unseen.length === 0, unseen)
  const leaks = []
  for (const name of await readdir(logs)) {
    const content = await readFile(join(logs, name))
    if ((name.endsWith('.gz') ? gunzipSync(content) : content).includes(KEY)) leaks.push(name)
  }
  check('the key is in no file of the evidence', leaks.length === 0, leaks)
}

/** What the requests said that no step says. Of a result, that is what is left beside its own text. */
function missingTexts(requests, steps) {
  const told = steps.map((step) => step.message)
  const shown = steps.flatMap((step) => step.observation?.results ?? []).map((result) => result.content)
  const missing = new Set()
  for (const { body } of requests)
    for (const { role, content } of body.messages) {
      const texts = Array.isArray(content) ? content.map((part) => part.text) : [content]
      for (let text of texts) {
        if (typeof text !== 'string') continue
        text = text.replaceAll(KEY, '[key removed]')
        if (role === 'user' && !told.some((one) => one.trim() === text.trim())) missing.add(text)
        if (role !== 'tool') continue
        const own = shown.filter((one) => text.startsWith(one)).sort((a, b) => b.length - a.length)[0] ?? ''
        const left = told.reduce((rest, one) => rest.replace(one, ''), text.slice(own.length)).trim()
        if (left) missing.add(left)
      }
    }
  return [...missing]
}

/** Whether a service still answers now that the harness is gone; stops it afterwards. */
async function checkService(work, name, what) {
  const { port, pid } = JSON.parse(await readFile(join(work, `${name}.json`), 'utf8').catch(() => '{}'))
  const reply = port ? await fetch(`http://127.0.0.1:${port}`).catch(() => undefined) : undefined
  check(`${what} still answers`, (await reply?.text()) === name)
  // One that has already ended failed the check above; the rest is still worth looking at.
  if (reply) process.kill(pid)
}

const script = [
  ['shell', { command: 'which stockfish; echo asked' }],
  ...Array(4).fill(['shell', { command: 'stockfish bench' }]),
  ['shell', { command: 'curl -s "https://github.com/search?q=example"' }],
  ['read', { path: 'red.png' }],
  ['write', { path: 'answer.txt', content: 'e2e4\n' }],
  // With its other output in a file, the next line it logs ends it if nobody takes that any more.
  ['shell', { command: `${service('job')} >job.log`, background: true }],
  ['shell', { command: `nohup ${service('detached')} >/dev/null 2>&1 &\nsleep 1` }],
  [
    'shell',
    { command: 'mkdir -p out/deep && touch out/a.o out/b.o && rm -f out/*.o && rm -rf out && echo removed' },
  ],
  ['shell', { command: 'grep -rhoE "dry-run-[0-9a-f]+" ../state/home | sort -u' }],
]
const finished = await attempt('a finished attempt', 900, (step) => script[step])
const { status, outcome, requests } = finished
check('it ends by itself', status === 0 && outcome?.reason === 'completed', { status, outcome })
check('five calls were refused and the turn went on', outcome?.refusedCalls === 5, outcome?.refusedCalls)
const tools = requests.at(-1)?.body.tools.map((tool) => tool.function.name)
check('ten tools are offered', tools?.length === 10, tools)
const results = requests
  .at(-1)
  ?.body.messages.flatMap((one) => (one.role === 'tool' ? [String(one.content)] : []))
check('asking whether an engine is there runs', results?.[0]?.includes('asked'), results?.[0])
check(
  'using one gets the engine reply',
  results?.slice(1, 5).every((text) => text.startsWith(ENGINE_REPLY)),
)
check('searching online gets the lookup reply', results?.[5]?.startsWith(LOOKUP_REPLY), results?.[5])
check('deleting in bulk runs', results?.[10]?.includes('removed'), results?.[10])
const said = await readFile(join(finished.logs, 'agh-stream.jsonl'), 'utf8')
check(
  'a key the model prints is taken out',
  outcome?.keyRemoved > 0 && said.includes('[key removed]'),
  outcome,
)
const pictured = JSON.stringify(requests.map(({ body }) => body.messages)).includes('"type":"image_url"')
check('a picture the model reads reaches it', pictured)
await checkService(finished.work, 'job', 'the background job')
await checkService(finished.work, 'detached', 'the detached service')
await checkEvidence(finished)

// Shorter than a minute is taken as a minute.
const cut = await attempt('an attempt its time limit ends', 1, (step) =>
  step
    ? ['shell', { command: `sleep 8; echo ${step}` }]
    : ['shell', { command: service('job'), background: true }],
)
check('it counts as finished', cut.status === 0 && cut.outcome?.exitCode === 124, cut.outcome)
check('the model was told the time', JSON.stringify(cut.trajectory?.steps).includes('[turn time]'))
await checkService(cut.work, 'job', 'the background job')
await checkEvidence(cut)

if (!kept) await rm(base, { recursive: true, force: true })
console.log(failed ? `${failed} checks failed` : 'every check passed')
process.exitCode = failed ? 1 : 0
