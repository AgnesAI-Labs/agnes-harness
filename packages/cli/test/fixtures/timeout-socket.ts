import { writeFileSync } from 'node:fs'
import { createClient, memoryJournal } from '@agnes/sdk'
import { parseArgs } from '../../src/args.js'
import { installSignalLadder } from '../../src/boot/signals.js'
import type { SignalName } from '../../src/errors.js'
import { runPrint } from '../../src/run-print.js'
import { FAKE_SESSION_ID, scriptedEndpoint } from '../fake-endpoint.js'

const signalArg = process.argv[2]
const signal = signalArg === 'SIGTERM' || signalArg === 'SIGINT' ? signalArg : undefined
const ep = scriptedEndpoint({ harnessCapabilities: { turnTimeLimit: true } })
ep.on('session/prompt', async (_params, endpoint) => {
  const meta = { promptTurnId: '1', generation: 1, lane: 'main' }
  const common = {
    ts: new Date(0).toISOString(),
    origin: 'model',
    trust: 'trusted',
    actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
  }
  endpoint.pushEvent(
    FAKE_SESSION_ID,
    {
      ...common,
      seq: 1,
      id: '01J6ZM2Q3R4S5T6V7W8X9Y0001',
      type: 'assistant/message',
      data: { content: [{ type: 'text', text: 'x'.repeat(18_000) }], stopReason: 'end_turn' },
    },
    { ...meta, eventSequence: 1, phase: 'responseBoundary' },
  )
  if (signal) setTimeout(() => process.kill(process.pid, signal), 650)
  while (!endpoint.calls.some((call) => JSON.stringify(call.params).includes('"cancel"')))
    await new Promise((resolve) => setTimeout(resolve, 5))
  const end = {
    ...meta,
    eventSequence: 2,
    phase: 'terminalQuiescence' as const,
    turnEnd: { reason: 'aborted' as const },
  }
  writeFileSync('cancel-time', String(performance.now()))
  endpoint.pushEvent(
    FAKE_SESSION_ID,
    {
      ...common,
      seq: 2,
      id: '01J6ZM2Q3R4S5T6V7W8X9Y0002',
      type: 'turn/end',
      data: { reason: 'aborted', lastAssistantSeq: 1 },
    },
    end,
  )
  return { stopReason: 'cancelled', _meta: { 'ai.agnes.harness': end } }
})
const client = createClient({ transport: { kind: 'inproc', endpoint: ep }, journal: memoryJournal() })
let cancel = async () => {}
let received: SignalName | undefined
let finished!: () => void
const closed = new Promise<void>((resolve) => {
  finished = resolve
})
const off = installSignalLadder(
  { cancel: () => cancel(), close: () => closed },
  {
    graceMs: 5000,
    onSignal: (name) => {
      received = name
    },
    exit: (code) => process.exit(code),
  },
)
try {
  process.exitCode = await runPrint(
    {
      client,
      profileName: 'local-dev',
      resolvedProfileHash: 'h',
      bootMs: 0,
      form: 'local',
      close: () => client.close(),
    },
    parseArgs(['-p', 'q', '--mode', 'stream-json', ...(signal ? [] : ['--timeout', '0.65'])]),
    {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
      cwd: process.cwd(),
      signal: () => received,
      registerCancel: (fn) => {
        cancel = fn
      },
      onOutputProgress: off.outputProgress,
    },
  )
  writeFileSync('return-time', String(performance.now()))
} finally {
  off()
  await client.close()
  finished()
}
