import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { main } from '../../src/index.js'
import { testDeps } from '../boot-host.js'

const mode = process.argv[2]
const stdout = process.stdout
const write = stdout.write.bind(stdout)
const transcript: string[] = []
let drains = 0
stdout.on('drain', () => drains++)
let notice: Promise<void> | undefined
type Callback = (err?: Error | null) => void
stdout.write = (chunk: string | Uint8Array, encoding?: BufferEncoding | Callback, callback?: Callback) => {
  const forward = () =>
    typeof encoding === 'function' ? write(chunk, encoding) : write(chunk, encoding, callback)
  transcript.push(String(chunk))
  if (mode === 'acp') return forward()
  if (mode === 'interleave') {
    write('A')
    write('B')
    process.stderr.write('C')
    return write('D', typeof encoding === 'function' ? encoding : callback)
  }
  notice = Promise.resolve().then(
    () =>
      new Promise<void>((resolve, reject) =>
        process.stderr.write('HOST-NOTICE\n', (e) => (e ? reject(e) : resolve())),
      ),
  )
  if (mode === 'split') {
    write('[first]')
    return forward()
  }
  if (typeof encoding === 'function') encoding()
  else callback?.()
  return true
}
const descriptor = Object.getOwnPropertyDescriptor(stdout, 'write')
const listeners = () => stdout.eventNames().map((event) => [event, stdout.rawListeners(event)])
const before = listeners()
const stdin = new PassThrough()
if (mode === 'acp') {
  for (const request of [
    { id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
    { id: 2, method: 'session/list', params: {} },
  ])
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...request })}\n`)
}
stdin.end()
const start = performance.now()
const code = await main(
  mode === 'acp' ? ['--mode', 'acp'] : ['--version'],
  {
    stdin,
    stdout,
    stderr: process.stderr,
    cwd: process.cwd(),
    env: process.env,
    agnesVersion: '0.0.0',
  },
  testDeps(process.cwd()),
)
assert.equal(code, 0)
if (mode === 'acp') assert.ok(drains > 0)
else {
  await notice
  assert.ok(performance.now() - start < 2_000)
  assert.deepEqual(transcript, [`agh 0.0.0 node ${process.versions.node} protocol _agnes/v1\n`])
  if (mode !== 'interleave') process.stderr.write('HOST-AFTER\n')
}
assert.deepEqual(Object.getOwnPropertyDescriptor(stdout, 'write'), descriptor)
assert.deepEqual(listeners(), before)
