import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireContextTransport, configureContextQuota } from '@agnes/host'
import { expect, it } from 'vitest'

it('reserves foreground capacity across processes until the physical owner drains', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-quota-'))
  configureContextQuota(dir, 2)
  const module = new URL('../../host/src/runtime/sessions/context-quota.ts', import.meta.url).href
  const code = `import { contextTransportQuota } from ${JSON.stringify(module)}
    const quota = contextTransportQuota(process.argv[1])
    const unsupported = quota.provider({physicalSendGate:true,async *infer(wire,options) {
      await options.beforePhysicalSend({attemptId:'no-proof'})
    }})
    await (await import('node:assert/strict')).rejects(async () => {
      for await (const event of unsupported.infer({},{signal:new AbortController().signal,beforePhysicalSend:async()=>{}})) {}
    }, /physical drain proof unavailable/)
    let logicalRelease, onCancel, onDrain
    const cancelled = new Promise(resolve => {onCancel = resolve})
    const drained = new Promise(resolve => {onDrain = resolve})
    const source = quota.provider({physicalSendGate:true,async *infer(wire, options) {
      const check = await options.beforePhysicalSend({attemptId:'one'},{drained})
      check()
      process.send('running')
      await cancelled
    }})
    const run = (async () => {
      for await (const event of source.infer({}, {signal:new AbortController().signal,
        beforePhysicalSend: async attempt => {logicalRelease = await quota.sideCallQuota(attempt)}})) {}
      logicalRelease()
      process.send('draining')
    })()
    process.on('message', async message => {
      if (message === 'cancel') onCancel()
      if (message === 'drained') {
        onDrain()
        await run
        setImmediate(() => process.send('released'))
      }
      if (message === 'hold-to-exit') {
        const failed = quota.provider({physicalSendGate:true,async *infer(wire,opts) {
          let reject
          const drained = new Promise((_, fail) => {reject=fail})
          const check = await opts.beforePhysicalSend({attemptId:'lost-drain'}, {drained})
          check()
          reject(new Error('lost drain evidence'))
        }})
        for await (const ev of failed.infer({}, {signal:new AbortController().signal,
          beforePhysicalSend:async attempt=>{logicalRelease=await quota.sideCallQuota(attempt)}})) {}
        logicalRelease()
        process.send('unproven')
      }
    })`
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, dir], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const exited = once(child, 'exit')
  try {
    expect(await once(child, 'message')).toEqual(['running', undefined])
    const fg = acquireContextTransport(dir, 'foreground')
    try {
      expect(() => acquireContextTransport(dir, 'background')).toThrow('skipped-busy')
      expect(() => acquireContextTransport(dir, 'foreground')).toThrow('skipped-busy')
      const draining = once(child, 'message')
      child.send('cancel')
      await draining
      expect(() => acquireContextTransport(dir, 'background')).toThrow('skipped-busy')
      const released = once(child, 'message')
      child.send('drained')
      await released
      const release = acquireContextTransport(dir, 'background')
      release()
      release()
      const unproven = once(child, 'message')
      child.send('hold-to-exit')
      expect(await unproven).toEqual(['unproven', undefined])
      expect(() => acquireContextTransport(dir, 'background')).toThrow('skipped-busy')
      child.kill()
      await exited
      acquireContextTransport(dir, 'background')()
    } finally {
      fg()
    }
  } finally {
    child.kill()
    await exited
    rmSync(dir, { recursive: true, force: true })
  }
})
