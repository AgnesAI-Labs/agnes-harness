// Development probe: one daemon, the sim-im plugin, one DM message and one approval, end to end.
// Usage (inside a built product checkout):
//   node --import tsx tools/channel-eval/probe.ts --dir <short dir> --port 4850
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { Host, INSTANCE_ID, sleep, until } from './lib/host.ts'
import { startScriptedModel } from './sim/scripted-model.ts'
import { startSimulator } from './sim/simulator.ts'

const { values } = parseArgs({
  options: { dir: { type: 'string' }, port: { type: 'string', default: '4850' }, permission: { type: 'string' } },
})
if (!values.dir) throw new Error('--dir is required')
const port = Number(values.port)
rmSync(values.dir, { recursive: true, force: true })
const host = new Host(values.dir, 'offline')
const sim = await startSimulator({ port, logFile: join(host.dir, 'sim.jsonl') })
const model = await startScriptedModel({ port: port + 1, model: 'scripted', logFile: join(host.dir, 'model.jsonl') })
const t0 = Date.now()
const mark = (text: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${text}`)
try {
  sim.addChat({ chat_id: 'oc_dm_owner01', name: 'owner01', chat_mode: 'p2p', p2p_open_id: 'ou_owner_01' })
  sim.addChat({ chat_id: 'oc_group_alpha', name: 'alpha', chat_mode: 'group' })
  await host.init({ route: 'scripted', api: 'openai-completions', baseUrl: model.baseUrl, model: 'scripted' })
  host.writePlugin(sim.baseUrl, [
    {
      id: INSTANCE_ID,
      workspace: host.ws,
      agent: 'default',
      credentialRefs: {},
      allowFrom: ['ou_owner_01', 'ou_member_02'],
      requireMention: true,
      unboundPolicy: 'guide',
    },
  ])
  await host.start()
  mark('daemon started')
  const client = await host.connect()
  await client.workspace.add(host.ws)
  const extension = await host.installPlugin()
  mark(`plugin enabled: ${extension}`)
  await until(() => sim.connected(), 'adapter long connection', 60_000)
  mark('adapter connected')
  const session = await client.session.new({
    cwd: host.ws,
    ...(values.permission ? { permission: values.permission } : {}),
  } as never)
  await session.setModel({ slot: 'primary', route: 'scripted', model: 'scripted' } as never)
  await session.detach().catch(() => undefined)
  mark(`session ${session.id}`)
  sim.userMessage({
    event_id: 'ev_probe_0001',
    message_id: 'om_probe_0001',
    chat_id: 'oc_dm_owner01',
    open_id: 'ou_owner_01',
    text: 'hello',
    create_time: String(Date.now()),
  })
  const target = await until(async () => {
    const instance = await host.channelInstance(session.id)
    return instance?.targets.find((row) => !row.unavailable)
  }, 'observed DM target')
  mark(`target ${JSON.stringify(target)}`)
  console.log(JSON.stringify(await host.channelInstance(session.id), null, 1))
  await host.bind(session.id, target.id, 'probe-bind-1')
  mark('bound')
  sim.userMessage({
    event_id: 'ev_probe_0002',
    message_id: 'om_probe_0002',
    chat_id: 'oc_dm_owner01',
    open_id: 'ou_owner_01',
    text: '#ECHO p1',
    create_time: String(Date.now()),
  })
  await until(() => sim.botMessages().some((m) => m.body.content.includes('ACK p1')), 'ACK p1', 90_000)
  mark('ACK p1 delivered')
  sim.userMessage({
    event_id: 'ev_probe_0003',
    message_id: 'om_probe_0003',
    chat_id: 'oc_dm_owner01',
    open_id: 'ou_owner_01',
    text: '#ACT p2',
    create_time: String(Date.now()),
  })
  const card = await until(
    () => sim.botMessages().find((m) => m.msg_type === 'interactive'),
    'approval card',
    90_000,
  ).catch(() => undefined)
  mark(`card ${card?.message_id} ${card?.body.content.slice(0, 400)}`)
  if (card) {
    const content = JSON.parse(card.body.content) as {
      elements: { tag: string; actions?: { value: unknown }[] }[]
    }
    const value = content.elements.find((e) => e.tag === 'action')?.actions?.[0]?.value
    sim.cardAction({
      event_id: 'ev_probe_0004',
      open_id: 'ou_owner_01',
      open_message_id: card.message_id,
      open_chat_id: 'oc_dm_owner01',
      value,
    })
    await until(() => sim.botMessages().some((m) => m.body.content.includes('p2')), 'DONE p2', 90_000).catch(
      (e) => mark(String(e)),
    )
  }
  await sleep(3000)
  const rows = host.ledger(session.id)
  const types: Record<string, number> = {}
  for (const row of rows) types[row.type] = (types[row.type] ?? 0) + 1
  console.log('ledger types', JSON.stringify(types))
  writeFileSync(join(host.dir, 'ledger.json'), JSON.stringify(rows, null, 1))
  const timeline = await (await client.session.attach(session.id)).projectUI(undefined, { surface: 'web' } as never)
  writeFileSync(join(host.dir, 'timeline.json'), JSON.stringify(timeline, null, 1))
  writeFileSync(join(host.dir, 'snapshot.json'), JSON.stringify(sim.snapshot(), null, 1))
  for (const m of sim.botMessages())
    console.log('BOT', m.chat_id, m.thread_id, m.msg_type, m.body.content.slice(0, 160), `rev=${m._sim.revisions.length}`)
} catch (error) {
  console.error('PROBE FAILED', error)
  console.error(host.daemonLog.slice(-2000))
  process.exitCode = 1
} finally {
  await host.stop().catch(() => {})
  await sim.close()
  await model.close()
  host.cleanup()
}
