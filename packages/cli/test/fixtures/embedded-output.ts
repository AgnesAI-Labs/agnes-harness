import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { main } from '../../src/index.js'
import { acquireOutputPipes } from '../../src/output/fd-output.js'
import { testDeps } from '../boot-host.js'

const outputs = [process.stdout, process.stderr]
const methods = ['_write', '_writev', 'write', 'cork', 'uncork'] as const
const snapshot = () =>
  outputs.flatMap((s) =>
    methods.map((key) => ({
      method: Reflect.get(s, key),
      descriptor: Object.getOwnPropertyDescriptor(s, key),
      drains: s.listenerCount('drain'),
      errors: s.listenerCount('error'),
    })),
  )
// tsx may inherit stderr for its compiler during static imports. Start the host with Node's
// asynchronous socket mode before testing the survival of a large unread host write.
writeFileSync('stdio-initialized', '')
while (!existsSync('host-nonblocking')) await delay(10)
const original = snapshot()
const release = acquireOutputPipes(outputs)
const concurrent = snapshot()
const other = acquireOutputPipes(outputs)
await release()
assert.deepEqual(snapshot(), concurrent)
await other()
assert.deepEqual(snapshot(), original)
const code = await main(
  ['-p', 'q', '--mode', 'json'],
  {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    cwd: process.cwd(),
    env: process.env,
    agnesVersion: 'test',
  },
  testDeps(process.cwd()),
)
assert.equal(code, 0)
assert.deepEqual(snapshot(), original)
writeFileSync('main-returned', '0')
process.stdout.write(Buffer.alloc(128 * 1024, 'H'))
setTimeout(() => {
  writeFileSync('host-alive', 'alive')
  process.exit(0)
}, 12_500)
