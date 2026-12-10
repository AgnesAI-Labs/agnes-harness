import assert from 'node:assert/strict'
import { existsSync, writeFileSync, writeSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { createTestHost } from '@agnes/host/testkit'
import { main } from '../../src/index.js'
import { say, testDeps } from '../boot-host.js'

const mode = process.argv[2]!
const failure = mode.startsWith('kill')
const out = process.stdout
const err = process.stderr
const snapshot = () =>
  [out, err].flatMap((s) =>
    ['write', '_write', '_writev', 'uncork', 'cork'].map((key) => Object.getOwnPropertyDescriptor(s, key)),
  )
const original = snapshot()
writeFileSync('ready', '')
while (!existsSync('start')) await delay(10)
const dir = process.cwd()
if (mode === 'kill-active') {
  const { acquireOutputPipes } = await import('../../src/output/fd-output.js')
  const release = acquireOutputPipes([out])
  out.on('error', () => {})
  const active = new Promise<Error | null | undefined>((resolve) =>
    out.write(Buffer.alloc(256 * 1024), resolve),
  )
  const queued = new Promise<Error | null | undefined>((resolve) => out.write('AFTER-UNCERTAIN', resolve))
  assert.match((await active)?.message ?? '', /delivery is uncertain/)
  assert.ok(!(await queued))
  await release()
} else {
  const running = main(
    ['-p', 'abc', '--mode', 'json'],
    {
      stdin: process.stdin,
      stdout: out,
      stderr: err,
      cwd: dir,
      env: process.env,
      agnesVersion: 'test',
    },
    testDeps(dir, {
      createHostImpl: async () =>
        (await createTestHost({ dataDir: dir, script: [say(failure ? 'x'.repeat(256 * 1024) : 'ok')] })).host,
    }),
  ).catch(() => 1)
  if (mode === 'kill-queued') {
    while (!existsSync('queue-marker')) await delay(5)
    const marker = new Promise<void>((resolve, reject) =>
      out.write('HOST-MARKER-1', (error) => (error ? reject(error) : resolve())),
    )
    writeFileSync('queued', '')
    await marker
  }
  assert.equal(await running, failure ? 1 : 0)
}
assert.deepEqual(snapshot(), original)
writeFileSync('returned', '')
while (!existsSync('checked')) await delay(10)
if (mode === 'kill-queued') writeSync(1, 'HOST-MARKER-2')
for (let i = 0; i < 8; i++) assert.equal(writeSync(1, Buffer.alloc(1024, 'H')), 1024)
writeFileSync('completed', '')
