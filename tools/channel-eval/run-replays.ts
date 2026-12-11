// Replay runner for evaluation item #30: delivers the 20 frozen protocol replays to one AGH instance through
// the local IM simulator and records, per replay, the four places 03 compares (channel messages, backend
// task, approval ledger, displayed state). No model: every turn is answered by sim/scripted-model.ts.
//
// Usage, inside a built product checkout (arm A or arm B), on the run host:
//   node --import tsx tools/channel-eval/run-replays.ts --dir <short run dir> --out <evidence dir> \
//     --arm b --port 4850 [--only R01,R06] [--keep]
//
// Ports: <port> simulator, <port>+1 scripted model. Output: <out>/setup.json, <out>/<replay id>.json,
// <out>/run.json. The checker (check.py) turns the evidence into verdicts; this file asserts nothing.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { type Client, Host, INSTANCE_ID, type LedgerRow, sleep, until } from './lib/host.ts'
import { startScriptedModel } from './sim/scripted-model.ts'
import { type Envelope, type SimMessage, type Simulator, startSimulator } from './sim/simulator.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

type Step = Record<string, unknown> & { op: string }
type Replay = {
  id: string
  title: string
  category: string
  order: string
  chatTypes: string[]
  tc: string[]
  steps: Step[]
  expect: Record<string, unknown>
}
type Manifest = {
  actors: Record<string, { open_id: string }>
  chats: Record<
    string,
    { chat_id: string; name?: string; chat_mode?: 'p2p' | 'group'; p2p?: string; thread_id?: string; root_id?: string; type: string }
  >
  sessions: Record<string, string>
  instance: { id: string; allowFrom: string[]; requireMention: boolean; unboundPolicy: 'guide' | 'auto-create' | 'silent' }
  setup: { session: string; chat: string; from: string; text: string; mention: boolean }[]
  history: Record<
    string,
    {
      container: 'group' | 'thread'
      thread_id?: string
      root_id?: string
      prefix: string
      count: number
      endsSecondsBeforeStart: number
      stepSeconds: number
      sameSecondAt: number[]
      pageOverlap: number
    }
  >
  replays: Replay[]
}

type Node = Record<string, unknown> & { kind: string }

const { values } = parseArgs({
  options: {
    dir: { type: 'string' },
    out: { type: 'string' },
    arm: { type: 'string', default: 'b' },
    port: { type: 'string', default: '4850' },
    only: { type: 'string' },
    keep: { type: 'boolean', default: false },
    permission: { type: 'string' },
  },
})
if (!values.dir || !values.out) throw new Error('--dir and --out are required')
const port = Number(values.port)
const manifest = JSON.parse(
  readFileSync(join(HERE, 'manifests', 'protocol-replays.json'), 'utf8'),
) as Manifest
const only = values.only ? new Set(values.only.split(',')) : undefined
const out = values.out
mkdirSync(out, { recursive: true })
rmSync(values.dir, { recursive: true, force: true })

const host = new Host(values.dir, 'offline')
const sim: Simulator = await startSimulator({ port, logFile: join(out, 'sim.jsonl') })
const model = await startScriptedModel({ port: port + 1, model: 'scripted', logFile: join(out, 'model.jsonl') })
const startedAt = Date.now()
const log = (text: string) => console.log(`[${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${text}`)

const sessions: Record<string, { id: string }> = {}
let client: Client

const simplify = (message: SimMessage) => ({
  message_id: message.message_id,
  chat_id: message.chat_id,
  thread_id: message.thread_id,
  parent_id: message.parent_id,
  msg_type: message.msg_type,
  sender: message.sender.sender_type === 'app' ? 'bot' : message.sender.id,
  create_time: message.create_time,
  sentAt: message._sim.sentAt,
  uuid: message._sim.uuid,
  content: message.body.content,
  revisions: message._sim.revisions.map((revision) => ({ at: revision.at, content: revision.content })),
})

async function timeline(sessionId: string): Promise<Node[]> {
  const session = await client.session.attach(sessionId, { filter: { acpUpdates: false } } as never)
  try {
    const view = (await session.projectUI(undefined, { surface: 'web' } as never)) as { nodes: Node[] }
    return view.nodes
  } finally {
    await session.detach().catch(() => undefined)
  }
}

const approvalNodeFor = (nodes: Node[], token: string) =>
  nodes.findLast(
    (node) =>
      node.kind === 'approval' &&
      (String(node.summary ?? '').includes(token) || String(node.subjectText ?? '').includes(token)),
  ) as (Node & { state: string; decisionRef?: { sessionId: string; id: string; revision: number } }) | undefined

async function findApproval(token: string) {
  for (const [name, session] of Object.entries(sessions)) {
    const node = approvalNodeFor(await timeline(session.id), token)
    if (node) return { name, sessionId: session.id, node }
  }
  return undefined
}

function historyTimes(runStart: number) {
  const times: Record<string, { start: string; end: string }> = {}
  for (const [name, set] of Object.entries(manifest.history)) {
    const end = runStart - set.endsSecondsBeforeStart * 1000
    const begin = end - set.count * set.stepSeconds * 1000
    times[name] = {
      start: new Date(Math.floor(begin / 1000) * 1000 - 60_000).toISOString(),
      end: new Date(Math.floor(end / 1000) * 1000 + 60_000).toISOString(),
    }
  }
  return times
}

function preloadHistory(runStart: number): Record<string, string[]> {
  const ids: Record<string, string[]> = {}
  const senders = Object.values(manifest.actors).map((actor) => actor.open_id)
  const group = manifest.chats.group
  if (!group) throw new Error('manifest has no group chat')
  for (const [name, set] of Object.entries(manifest.history)) {
    const end = Math.floor((runStart - set.endsSecondsBeforeStart * 1000) / 1000) * 1000
    const rows = []
    let time = end - set.count * set.stepSeconds * 1000
    let shared: number | undefined
    for (let index = 1; index <= set.count; index++) {
      time += set.stepSeconds * 1000
      // Messages listed in sameSecondAt share the second of the first of them.
      if (set.sameSecondAt.includes(index)) {
        shared ??= time
      }
      const createTime = set.sameSecondAt.includes(index) ? (shared as number) + (index % 5) * 100 : time
      rows.push({
        chat_id: group.chat_id,
        msg_type: 'text',
        content: JSON.stringify({ text: `history ${name} #${String(index).padStart(3, '0')}` }),
        sender: {
          id: senders[index % senders.length] as string,
          id_type: 'open_id' as const,
          sender_type: 'user' as const,
          tenant_key: 'tk_sim',
        },
        message_id: `${set.prefix}${String(index).padStart(3, '0')}`,
        create_time: String(createTime),
        ...(set.container === 'thread'
          ? { thread_id: set.thread_id as string, root_id: set.root_id as string, parent_id: set.root_id as string }
          : {}),
      })
    }
    ids[name] = sim.preload(rows).map((message) => message.message_id)
    const container = set.container === 'thread' ? (set.thread_id as string) : group.chat_id
    if (set.pageOverlap > 0) sim.setPageOverlap(container, set.pageOverlap)
  }
  return ids
}

async function bootAndPair(): Promise<Record<string, unknown>> {
  for (const chat of Object.values(manifest.chats)) {
    if (!chat.chat_mode) continue
    sim.addChat({
      chat_id: chat.chat_id,
      name: chat.name ?? chat.chat_id,
      chat_mode: chat.chat_mode,
      ...(chat.p2p ? { p2p_open_id: manifest.actors[chat.p2p]?.open_id } : {}),
    })
  }
  await host.init({ route: 'scripted', api: 'openai-completions', baseUrl: model.baseUrl, model: 'scripted' })
  host.writePlugin(sim.baseUrl, [
    {
      id: INSTANCE_ID,
      workspace: host.ws,
      agent: 'default',
      credentialRefs: {},
      allowFrom: manifest.instance.allowFrom,
      requireMention: manifest.instance.requireMention,
      unboundPolicy: manifest.instance.unboundPolicy,
    },
  ])
  await host.start()
  client = await host.connect()
  await client.workspace.add(host.ws)
  const extension = await host.installPlugin()
  await until(() => sim.connected(), 'adapter long connection', 120_000)
  log(`daemon up, plugin ${extension}, adapter connected`)
  const pairing: Record<string, unknown> = { extension }
  const base = Date.now()
  let n = 0
  for (const row of manifest.setup) {
    const chat = manifest.chats[row.chat]
    const actor = manifest.actors[row.from]
    if (!chat || !actor) throw new Error(`bad setup row ${JSON.stringify(row)}`)
    // Without a key every session of one workspace is the same session.
    const session = await client.session.new({
      cwd: host.ws,
      sessionKey: `replay-${row.session.toLowerCase().replace('_', '-')}`,
      ...(values.permission ? { permission: values.permission } : {}),
    } as never)
    await session.setModel({ slot: 'primary', route: 'scripted', model: 'scripted' } as never)
    await session.detach().catch(() => undefined)
    sessions[row.session] = { id: session.id }
    const before = new Set((await host.channelInstance(session.id))?.targets.map((target) => target.id) ?? [])
    n += 1
    sim.userMessage({
      event_id: `ev_setup_${n}`,
      message_id: `om_setup_${n}`,
      chat_id: chat.chat_id,
      open_id: actor.open_id,
      text: row.text,
      create_time: String(base + n),
      mention_bot: row.mention,
      ...(chat.thread_id ? { thread_id: chat.thread_id, root_id: chat.root_id, parent_id: chat.root_id } : {}),
    })
    // A direct chat or a group is listed by name once the adapter has discovered or observed it; a topic
    // appears only after a message in it, as a target that was not there before.
    const target = await until(
      async () => {
        const targets = (await host.channelInstance(session.id))?.targets ?? []
        if (chat.thread_id) return targets.find((item) => !before.has(item.id) && !item.unavailable)
        return targets.find((item) => !item.unavailable && (item.label === chat.name || item.label === chat.chat_id))
      },
      `observed target for ${row.chat}`,
      60_000,
    )
    await host.bind(session.id, target.id, `pair-${row.session}`)
    pairing[row.session] = { sessionId: session.id, chat: row.chat, targetId: target.id, label: target.label }
    log(`paired ${row.session} ↔ ${row.chat} (${target.label})`)
  }
  await sleep(2000)
  return pairing
}

type Refs = {
  envelopes: Map<string, Envelope>
  cards: Map<string, SimMessage>
  messageIds: Map<string, string>
  eventIds: Map<string, string>
}

async function runReplay(replay: Replay, hist: Record<string, { start: string; end: string }>) {
  const base = Date.now()
  const refs: Refs = { envelopes: new Map(), cards: new Map(), messageIds: new Map(), eventIds: new Map() }
  const marks = {
    bot: sim.botMessages().length,
    requests: sim.requests().length,
    deliveries: sim.deliveries().length,
    ledger: Object.fromEntries(
      Object.entries(sessions).map(([name, session]) => [name, host.ledger(session.id).at(-1)?.seq ?? 0]),
    ),
    effects: effects().length,
  }
  const notes: string[] = []
  const stepLog: { op: string; at: number; ms: number; ok: boolean; note?: string }[] = []
  const substitute = (text: string) =>
    text.replace(/\{(\w+)_(start|end)\}/g, (_all, name: string, edge: 'start' | 'end') => hist[name]?.[edge] ?? '')
  let failed: string | undefined
  for (const step of replay.steps) {
    const started = Date.now()
    let note: string | undefined
    try {
      switch (step.op) {
        case 'message': {
          const chat = manifest.chats[step.chat as string]
          const actor = manifest.actors[step.from as string]
          if (!chat || !actor) throw new Error('unknown chat or actor')
          const ref = step.ref as string
          const same = step.same_message_as as string | undefined
          const messageId = same
            ? (refs.messageIds.get(same) as string)
            : `om_${replay.id.toLowerCase()}_${ref}`
          const eventId = `ev_${replay.id.toLowerCase()}_${ref}${step.event_suffix ?? ''}`
          refs.messageIds.set(ref, messageId)
          refs.eventIds.set(ref, eventId)
          const envelope = sim.userMessage({
            event_id: eventId,
            message_id: messageId,
            chat_id: chat.chat_id,
            open_id: actor.open_id,
            text: substitute(step.text as string),
            create_time: String(base + Number(step.ct ?? 0)),
            mention_bot: step.mention === true,
            ...(chat.thread_id ? { thread_id: chat.thread_id, root_id: chat.root_id, parent_id: chat.root_id } : {}),
            deliver: step.hold !== true,
          })
          refs.envelopes.set(ref, envelope)
          break
        }
        case 'deliver':
          for (const ref of step.refs as string[]) {
            const envelope = refs.envelopes.get(ref)
            if (!envelope) throw new Error(`unknown ref ${ref}`)
            const known = sim.deliveries().some((row) => row.eventId === envelope.header.event_id)
            if (known) sim.redeliver(envelope.header.event_id)
            else sim.submit(envelope)
          }
          break
        case 'redeliver': {
          const envelope = refs.envelopes.get(step.ref as string)
          if (!envelope) throw new Error(`unknown ref ${String(step.ref)}`)
          for (let i = 0; i < Number(step.times ?? 1); i++) sim.redeliver(envelope.header.event_id)
          break
        }
        case 'wait_reply': {
          const text = step.text as string
          await until(
            () => sim.botMessages().slice(marks.bot).some((message) => message.body.content.includes(text)),
            `reply ${text}`,
            Number(step.timeoutSec ?? 90) * 1000,
          )
          break
        }
        case 'wait_card': {
          const token = step.token as string
          // The card names the decision, not the command: find the session's pending approval for this
          // token, then the card whose buttons carry that decision id.
          const card = await until(
            async () => {
              const id = (await findApproval(token))?.node.decisionRef?.id
              if (!id) return undefined
              return sim
                .botMessages()
                .slice(marks.bot)
                .find((message) => (message._sim.revisions[0]?.content ?? '').includes(`/${id}/`))
            },
            `approval card ${token}`,
            Number(step.timeoutSec ?? 90) * 1000,
            400,
          )
          refs.cards.set(step.card as string, card)
          note = card.message_id
          break
        }
        case 'click': {
          const card = refs.cards.get(step.card as string)
          const actor = manifest.actors[step.by as string]
          if (!card || !actor) throw new Error('unknown card or actor')
          // The button value comes from the card as it was first sent: an old card keeps its old buttons.
          const first = JSON.parse(card._sim.revisions[0]?.content ?? '{}') as {
            elements?: { tag: string; actions?: { value: { v?: string } }[] }[]
          }
          const buttons = first.elements?.find((element) => element.tag === 'action')?.actions ?? []
          const wanted = buttons.find((button) => button.value.v === step.verdict)
          // A verdict the card never offered is still a callback a client can forge.
          const value = wanted?.value ?? { ...(buttons[0]?.value ?? {}), v: step.verdict }
          const ref = step.ref as string
          const eventId = `ev_${replay.id.toLowerCase()}_${ref}`
          refs.eventIds.set(ref, eventId)
          const chatOverride = step.chat_override ? manifest.chats[step.chat_override as string] : undefined
          const envelope = sim.cardAction({
            event_id: eventId,
            open_id: actor.open_id,
            open_message_id: card.message_id,
            open_chat_id: chatOverride?.chat_id ?? card.chat_id,
            value,
            deliver: step.hold !== true,
          })
          refs.envelopes.set(ref, envelope)
          break
        }
        case 'wait_decided': {
          const token = step.token as string
          await until(
            async () => {
              const found = await findApproval(token)
              return found && found.node.state !== 'pending' ? found : undefined
            },
            `approval ${token} decided`,
            Number(step.timeoutSec ?? 60) * 1000,
            400,
          )
          break
        }
        case 'assert_pending': {
          const found = await findApproval(step.token as string)
          note = `state=${found?.node.state ?? 'missing'}`
          break
        }
        case 'decide_in_agh': {
          const found = await until(() => findApproval(step.token as string), 'approval node', 30_000, 400)
          if (!found.node.decisionRef) throw new Error('approval node has no decision reference')
          await client.approval.decide(
            {
              ...found.node.decisionRef,
              commandId: `agh-ui-${replay.id}-${step.token}`,
              response: { option: step.verdict as string, value: null },
            } as never,
            undefined as never,
          )
          break
        }
        case 'cancel_session': {
          const target = sessions[step.session as string]
          if (!target) throw new Error('unknown session')
          const session = await client.session.attach(target.id, { filter: { acpUpdates: false } } as never)
          try {
            await session.cancel()
          } finally {
            await session.detach().catch(() => undefined)
          }
          break
        }
        case 'wait_card_closed': {
          const card = refs.cards.get(step.card as string)
          if (!card) throw new Error('unknown card')
          await until(
            () => (sim.message(card.message_id)?._sim.revisions.length ?? 0) > 1,
            'card edited after settlement',
            Number(step.timeoutSec ?? 30) * 1000,
          ).catch(() => {
            note = 'card was not edited'
          })
          break
        }
        case 'quiet':
          await sleep(Number(step.ms ?? 2500))
          break
        case 'lose_acks':
          sim.loseAcks(step.value === true)
          break
        case 'refuse_connections':
          sim.acceptConnections(step.value !== true)
          break
        case 'drop_connection':
          sim.dropConnection()
          break
        case 'wait_connected':
          await until(() => sim.connected(), 'adapter reconnect', Number(step.timeoutSec ?? 60) * 1000)
          break
        case 'wait_no_pending':
          await until(() => sim.pending().length === 0, 'all events acknowledged', 60_000).catch(() => {
            note = `still pending: ${sim.pending().join(',')}`
          })
          break
        case 'kill_daemon':
          await host.kill()
          break
        case 'start_daemon':
          await host.start()
          client = await host.connect()
          await host.refreshExtension()
          break
        default:
          throw new Error(`unknown step ${step.op}`)
      }
      stepLog.push({ op: step.op, at: started, ms: Date.now() - started, ok: true, ...(note ? { note } : {}) })
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      stepLog.push({ op: step.op, at: started, ms: Date.now() - started, ok: false, note: text })
      notes.push(`step ${step.op} failed: ${text}`)
      // A wait that times out is evidence (the expected thing did not happen): go on to the next step.
      if (!text.startsWith('timed out')) {
        failed = text
        break
      }
    }
  }
  // ---- evidence: the four places ------------------------------------------------------------------
  const sessionEvidence: Record<string, unknown> = {}
  for (const [name, session] of Object.entries(sessions)) {
    let nodes: Node[] = []
    let timelineError: string | undefined
    try {
      nodes = await timeline(session.id)
    } catch (error) {
      timelineError = String(error)
    }
    const rows: LedgerRow[] = host.ledger(session.id).filter((row) => row.seq > (marks.ledger[name] ?? 0))
    sessionEvidence[name] = {
      sessionId: session.id,
      ledger: rows.map((row) => ({ seq: row.seq, ts: row.ts, type: row.type, lane: row.lane, origin: row.origin, data: row.data })),
      timeline: nodes,
      ...(timelineError ? { timelineError } : {}),
    }
  }
  const evidence = {
    id: replay.id,
    arm: values.arm,
    title: replay.title,
    startedAt: base,
    endedAt: Date.now(),
    runnerError: failed,
    notes,
    steps: stepLog,
    refs: {
      events: Object.fromEntries(refs.eventIds),
      messages: Object.fromEntries(refs.messageIds),
      cards: Object.fromEntries([...refs.cards].map(([name, card]) => [name, card.message_id])),
    },
    channel: {
      deliveries: sim.deliveries().slice(marks.deliveries),
      allDeliveries: sim
        .deliveries()
        .filter((row) => [...refs.eventIds.values()].includes(row.eventId)),
      botMessages: sim.botMessages().slice(marks.bot).map(simplify),
      cards: Object.fromEntries(
        [...refs.cards].map(([name, card]) => [name, simplify(sim.message(card.message_id) as SimMessage)]),
      ),
      requests: sim.requests().slice(marks.requests),
      pendingEvents: sim.pending(),
    },
    sessions: sessionEvidence,
    effects: effects().slice(marks.effects),
    effectsAll: effects(),
  }
  writeFileSync(join(out, `${replay.id}.json`), `${JSON.stringify(evidence, null, 1)}\n`)
  return { failed, notes }
}

function effects(): string[] {
  const file = join(host.ws, 'effects.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
}

let exitCode = 0
try {
  const runStart = Date.now()
  const historyIds = preloadHistory(runStart)
  const hist = historyTimes(runStart)
  // The topic roots exist on the platform before the run.
  const group = manifest.chats.group
  const topic = manifest.chats.topic
  if (group && topic?.root_id)
    sim.preload([
      {
        chat_id: group.chat_id,
        msg_type: 'text',
        content: JSON.stringify({ text: 'topic t1 root' }),
        sender: { id: 'ou_member_02', id_type: 'open_id', sender_type: 'user', tenant_key: 'tk_sim' },
        message_id: topic.root_id,
        create_time: String(runStart - 7200_000),
      },
    ])
  const pairing = await bootAndPair()
  const setup = {
    arm: values.arm,
    runStart,
    pairing,
    history: Object.fromEntries(
      Object.entries(historyIds).map(([name, ids]) => [name, { ids, window: hist[name] }]),
    ),
    setupBotMessages: sim.botMessages().map(simplify),
  }
  writeFileSync(join(out, 'setup.json'), `${JSON.stringify(setup, null, 1)}\n`)
  const done: Record<string, unknown>[] = []
  for (const replay of manifest.replays) {
    if (only && !only.has(replay.id)) continue
    log(`${replay.id} ${replay.title}`)
    const result = await runReplay(replay, hist)
    done.push({ id: replay.id, runnerError: result.failed ?? null, notes: result.notes })
    if (result.failed) log(`  runner error: ${result.failed}`)
    for (const note of result.notes) log(`  ${note}`)
  }
  writeFileSync(
    join(out, 'run.json'),
    `${JSON.stringify(
      {
        arm: values.arm,
        startedAt,
        endedAt: Date.now(),
        replays: done,
        sessions,
        daemonStartRetries: host.startRetries,
        duplicateSends: sim.snapshot().duplicateSends,
        connectionLog: sim.snapshot().connectionLog,
        modelRequests: model.requests(),
      },
      null,
      1,
    )}\n`,
  )
  log('done')
} catch (error) {
  console.error('RUN FAILED', error)
  writeFileSync(join(out, 'run-failed.txt'), String(error instanceof Error ? error.stack : error))
  exitCode = 1
} finally {
  await host.stop().catch(() => {})
  await sim.close()
  await model.close()
  if (!values.keep) rmSync(host.dir, { recursive: true, force: true })
}
process.exit(exitCode)
