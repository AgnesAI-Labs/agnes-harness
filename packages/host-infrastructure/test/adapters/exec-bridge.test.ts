import type { ChildProcess } from 'node:child_process'
import { Duplex } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { attachProcessBridge } from '../../src/adapters/exec-bridge.js'

function attach(handler: (frame: unknown) => Promise<unknown> = async (frame) => frame) {
  const pipe = new Duplex({ read() {}, write: (_chunk, _encoding, done) => done() })
  const terminate = vi.fn()
  attachProcessBridge({ stdio: [null, null, null, pipe] } as unknown as ChildProcess, handler, terminate)
  return { pipe, terminate }
}

it('leaves the process running when it drops the pipe, so it can still report why it failed', async () => {
  let refuse: (reason: Error) => void = () => {}
  const { pipe, terminate } = attach(
    () =>
      new Promise((_resolve, reject) => {
        refuse = reject
      }),
  )
  pipe.push('{"id":1}\n')
  await vi.waitFor(() => expect(pipe.readableLength).toBe(0))
  // Linux reports this when the peer closes with a reply it has not read.
  pipe.destroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
  await new Promise((resolve) => pipe.once('close', resolve))
  refuse(new Error('the call failed after the process left'))
  await new Promise((resolve) => setImmediate(resolve))
  expect(terminate).not.toHaveBeenCalled()
})

it('ends the process on a frame that is not JSON', async () => {
  const { pipe, terminate } = attach()
  pipe.push('not json\n')
  await vi.waitFor(() => expect(terminate).toHaveBeenCalledTimes(1))
})
