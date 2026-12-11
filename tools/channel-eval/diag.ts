// Diagnostics behind two replay findings (not part of the frozen set; nothing here feeds a verdict):
//   restart  after the daemon is killed and started again, are bindings restored, and is a message that
//            arrives right at reconnect / 20 s later / 60 s later routed?
//   cancel   after the task is stopped while an approval is pending, is the next channel message processed,
//            and does a later one or a prompt from the AGH side wake it?
//
//   node --import tsx tools/channel-eval/diag.ts --case restart|cancel --dir <short dir> --port 4856
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { Host, INSTANCE_ID, sleep, until } from './lib/host.ts'
import { startScriptedModel } from './sim/scripted-model.ts'
import { startSimulator } from './sim/simulator.ts'

const { values } = parseArgs({
  options: {
    case: { type: 'string' },
    dir: { type: 'string' },
    port: { type: 'string', default: '4856' },
    // restart case only: lose the acknowledgements of the messages handled before the kill (they come again
    // after the restart), and/or first leave another session with a stopped task and an unprocessed message.
    'lose-acks': { type: 'boolean', default: false },
    'stuck-first': { type: 'boolean', default: false },
  },
})
if (!values.dir || !values.case) throw new Error('--case and --dir are required')
const port = Number(values.port)
rmSync(values.dir, { recursive: true, force: true })
const host = new Host(values.dir, 'offline')
const sim = await startSimulator({ port })
const model = await startScriptedModel({ port: port + 1, model: 'scripted' })
const t0 = Date.now()
const say = (text: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${text}`)
const OWNER = 'ou_owner_01'
let n = 0
function post(chat: string, text: string, thread?: string) {
  n += 1
  sim.userMessage({
    event_id: `ev_diag_${n}`,
    message_id: `om_diag_${n}`,
    chat_id: chat,
    open_id: OWNER,
    text,
    create_time: String(Date.now()),
    mention_bot: chat !== 'oc_dm_owner01',
    ...(thread ? { thread_id: thread, root_id: 'om_root_t1', parent_id: 'om_root_t1' } : {}),
  })
}
const replied = (text: string) => sim.botMessages().some((message) => message.body.content.includes(text))
const waitReply = (text: string, ms: number) =>
  until(() => replied(text), text, ms).then(
    () => true,
    () => false,
  )
function logs(pattern: RegExp, limit = 30) {
  const found: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name)
      const stat = statSync(file)
      if (stat.isDirectory()) walk(file)
      else if (/\.(log|jsonl|ndjson)$/.test(name) && stat.size < 20_000_000)
        for (const line of readFileSync(file, 'utf8').split('\n')) if (pattern.test(line)) found.push(`${name}: ${line.slice(0, 400)}`)
    }
  }
  try {
    walk(host.home)
  } catch {
    // no logs
  }
  for (const line of found.slice(-limit)) console.log(`  LOG ${line}`)
}
try {
  sim.addChat({ chat_id: 'oc_dm_owner01', name: 'dm-owner01', chat_mode: 'p2p', p2p_open_id: OWNER })
  sim.addChat({ chat_id: 'oc_group_alpha', name: 'group-alpha', chat_mode: 'group' })
  await host.init({ route: 'scripted', api: 'openai-completions', baseUrl: model.baseUrl, model: 'scripted' })
  host.writePlugin(sim.baseUrl, [
    { id: INSTANCE_ID, workspace: host.ws, agent: 'default', credentialRefs: {}, allowFrom: [OWNER], requireMention: true, unboundPolicy: 'guide' },
  ])
  await host.start()
  let client = await host.connect()
  await client.workspace.add(host.ws)
  await host.installPlugin()
  await until(() => sim.connected(), 'adapter connection', 120_000)
  const make = async (key: string, chat: string, label: string | undefined, thread?: string) => {
    const session = await client.session.new({ cwd: host.ws, sessionKey: key } as never)
    await session.setModel({ slot: 'primary', route: 'scripted', model: 'scripted' } as never)
    await session.detach().catch(() => undefined)
    const before = new Set((await host.channelInstance(session.id))?.targets.map((row) => row.id) ?? [])
    post(chat, 'setup', thread)
    const target = await until(async () => {
      const targets = (await host.channelInstance(session.id))?.targets ?? []
      return label ? targets.find((row) => row.label === label) : targets.find((row) => !before.has(row.id))
    }, 'target')
    await host.bind(session.id, target.id, `bind-${key}`)
    return session.id
  }
  const dm = await make('diag-dm', 'oc_dm_owner01', 'dm-owner01')
  const bindings = async (id: string) => JSON.stringify((await host.channelInstance(id))?.bindings)
  if (values.case === 'restart') {
    const topic = await make('diag-topic', 'oc_group_alpha', undefined, 'omt_topic_t1')
    await sleep(1500)
    if (values['stuck-first']) {
      const group = await make('diag-group', 'oc_group_alpha', 'group-alpha')
      post('oc_group_alpha', '#ACT g1')
      await until(() => sim.botMessages().some((message) => message._sim.revisions[0]?.content.includes('"k":"appr"')), 'approval card', 90_000)
      const stopped = await client.session.attach(group, { filter: { acpUpdates: false } } as never)
      await stopped.cancel()
      await stopped.detach().catch(() => undefined)
      await sleep(3000)
      post('oc_group_alpha', '#ECHO g2')
      say(`group message after stop: ${await waitReply('ACK g2', 20_000)}`)
    }
    if (values['lose-acks']) sim.loseAcks(true)
    post('oc_dm_owner01', '#ECHO d1')
    post('oc_group_alpha', '#ECHO t1', 'omt_topic_t1')
    say(`before kill: dm reply ${await waitReply('ACK d1', 60_000)}, topic reply ${await waitReply('ACK t1', 60_000)}`)
    say(`bindings before: dm ${await bindings(dm)} topic ${await bindings(topic)}`)
    await sleep(1500)
    await host.kill()
    sim.loseAcks(false)
    say(`pending at kill: ${sim.pending().join(',') || 'none'}`)
    post('oc_dm_owner01', '#ECHO d2')
    post('oc_group_alpha', '#ECHO t2', 'omt_topic_t1')
    await host.start()
    client = await host.connect()
    await host.refreshExtension()
    await until(() => sim.connected(), 'adapter reconnect', 240_000)
    say(`reconnected; pending ${sim.pending().join(',') || 'none'}`)
    say(`bindings right after restart: dm ${await bindings(dm)} topic ${await bindings(topic)}`)
    say(`sent while down: dm ${await waitReply('ACK d2', 40_000)}, topic ${await waitReply('ACK t2', 5_000)}`)
    post('oc_dm_owner01', '#ECHO d3')
    post('oc_group_alpha', '#ECHO t3', 'omt_topic_t1')
    say(`sent ~45 s after restart: dm ${await waitReply('ACK d3', 40_000)}, topic ${await waitReply('ACK t3', 5_000)}`)
    say(`bindings later: dm ${await bindings(dm)} topic ${await bindings(topic)}`)
    // Does opening the session from the AGH side change anything?
    for (const id of [dm, topic]) {
      const session = await client.session.attach(id, { filter: { acpUpdates: false } } as never)
      await session.projectUI(undefined, { surface: 'web' } as never)
      await session.detach().catch(() => undefined)
    }
    post('oc_dm_owner01', '#ECHO d4')
    post('oc_group_alpha', '#ECHO t4', 'omt_topic_t1')
    say(`after opening the sessions in AGH: dm ${await waitReply('ACK d4', 40_000)}, topic ${await waitReply('ACK t4', 5_000)}`)
    say(`late replies: d2 ${replied('ACK d2')} t2 ${replied('ACK t2')} d3 ${replied('ACK d3')} t3 ${replied('ACK t3')}`)
    for (const id of [dm, topic]) say(`ledger ${id}: ${host.ledger(id).filter((row) => row.type === 'inbox' || (row.type === 'user/message' && row.origin === 'principal')).map((row) => `${row.seq}:${row.type}`).join(' ')}`)
    for (const message of sim.botMessages().slice(-8)) say(`BOT ${message.chat_id} ${message.thread_id} ${message.body.content.slice(0, 80)}`)
    logs(/channel|binding|simim/i, 40)
  } else {
    post('oc_dm_owner01', '#ACT c1')
    await until(() => sim.botMessages().some((message) => message._sim.revisions[0]?.content.includes('"k":"appr"')), 'approval card', 90_000)
    const session = await client.session.attach(dm, { filter: { acpUpdates: false } } as never)
    await session.cancel()
    await session.detach().catch(() => undefined)
    await sleep(3000)
    post('oc_dm_owner01', '#ECHO c2')
    say(`first message after stop: ${await waitReply('ACK c2', 45_000)}`)
    post('oc_dm_owner01', '#ECHO c3')
    say(`second message after stop: c3 ${await waitReply('ACK c3', 45_000)}; c2 by now ${replied('ACK c2')}`)
    const again = await client.session.attach(dm, { filter: { acpUpdates: false } } as never)
    const view = (await again.projectUI(undefined, { surface: 'web' } as never)) as { opState?: unknown; pendingInputs?: unknown }
    say(`opState ${JSON.stringify(view.opState)} pendingInputs ${JSON.stringify(view.pendingInputs).slice(0, 400)}`)
    void again.prompt('#ECHO c4', { unattended: true } as never).catch((error: unknown) => say(`prompt error ${String(error)}`))
    say(`prompt from the AGH side: c4 ${await waitReply('ACK c4', 60_000)}; c2 ${replied('ACK c2')} c3 ${replied('ACK c3')}`)
    await again.detach().catch(() => undefined)
    say(`ledger tail: ${host.ledger(dm).slice(-14).map((row) => `${row.seq}:${row.type}`).join(' ')}`)
    for (const message of sim.botMessages().slice(-8)) say(`BOT ${message.body.content.slice(0, 90)}`)
  }
} catch (error) {
  console.error('DIAG FAILED', error)
} finally {
  await host.stop().catch(() => {})
  await sim.close()
  await model.close()
  host.cleanup()
}
process.exit(0)
