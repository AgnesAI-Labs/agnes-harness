import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout as delay, setImmediate } from 'node:timers/promises'
import { createTestHost } from '@agnes/host/testkit'
import { main } from '../../src/index.js'
import { acquireOutputPipes } from '../../src/output/fd-output.js'
import { say, testDeps } from '../boot-host.js'

const mode = process.argv[2]
const errors: string[] = []
const out = process.stdout
if (mode !== 'private') out.on('error', (error: NodeJS.ErrnoException) => errors.push(String(error.code)))
const writeMarker = () =>
  new Promise<string | undefined>((resolve) => {
    out.write('HOST-MARKER', (error) => resolve((error as NodeJS.ErrnoException | null)?.code))
  })
if (mode === 'direct') {
  const release = acquireOutputPipes([out])
  try {
    for (let n = 0; n < 2; n++) {
      assert.equal(await writeMarker(), 'EPIPE')
      await setImmediate()
    }
    assert.deepEqual(errors, ['EPIPE', 'EPIPE'])
  } finally {
    await release()
  }
} else {
  const dir = process.cwd()
  const running = main(
    ['-p', 'abc', '--mode', 'json'],
    {
      stdin: process.stdin,
      stdout: out,
      stderr: process.stderr,
      cwd: dir,
      env: process.env,
      agnesVersion: 'test',
    },
    testDeps(dir, {
      createHostImpl: async () =>
        (await createTestHost({ dataDir: dir, script: [say('x'.repeat(256 * 1024))] })).host,
    }),
  )
  if (mode === 'concurrent') {
    while (!existsSync('host-write')) await delay(2)
    const written = writeMarker()
    writeFileSync('host-queued', '')
    assert.equal(await written, 'EPIPE')
    await setImmediate()
    assert.deepEqual(errors, ['EPIPE'])
  }
  assert.equal(await running, 0)
}
