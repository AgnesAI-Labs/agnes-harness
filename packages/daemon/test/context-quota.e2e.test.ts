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
      if (message === 'exit') process.disconnect()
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
      child.send('exit')
      await exited
    } finally {
      fg()
    }
  } finally {
    child.kill()
    await exited
    rmSync(dir, { recursive: true, force: true })
  }
})

it('allows synchronous takeover in the reserved worker slot while a cancelled summary dispatcher drains', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-takeover-quota-'))
  configureContextQuota(dir, 2)
  const worker = new URL('../../worker-runtime/src/hosted-sessions.ts', import.meta.url).href
  const host = new URL('../../host/src/runtime/sessions/context-quota.ts', import.meta.url).href
  const script = `import assert from 'node:assert/strict'
    import {contextTransportQuota} from ${JSON.stringify(host)}
    import {withCompactionDrain} from ${JSON.stringify(worker)}
    const quota=contextTransportQuota(process.argv[1])
    const context=withCompactionDrain({provider:quota.provider,ports:()=>({sideCallQuota:quota.sideCallQuota})})
    const {sideCallQuota}=context.ports()
    const drains=new Map()
    const proof=context.provider({physicalSendGate:true,async *infer(wire,opts){
      let end
      const drained=new Promise(resolve=>{end=resolve})
      drains.set(wire.model,end)
      const check=await opts.beforePhysicalSend({attemptId:wire.model},{drained})
      check()
    }})
    async function dispatch(id,effectId){
      let permit
      for await (const _ of proof.infer({model:id},{signal:new AbortController().signal,
        beforePhysicalSend:async attempt=>{permit=await sideCallQuota({...attempt,effectId})}})) {}
      permit()
      return permit
    }
    const cancelled=await dispatch('old','side:c0:old')
    await assert.rejects(dispatch('competing','side:c0:competing'),{code:'skipped-busy'})
    const takeover=await dispatch('new','e-foreground')
    let proven=false
    cancelled.drained.then(()=>{proven=true})
    drains.get('new')()
    await takeover.drained
    assert.equal(proven,false)
    await assert.rejects(dispatch('still-held','side:c0:held'),{code:'skipped-busy'})
    drains.get('old')()
    await cancelled.drained
    const final=await dispatch('another','side:c0:another')
    drains.get('another')()
    await final.drained`
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, dir], {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let error = ''
  child.stderr.on('data', (chunk) => {
    error += chunk
  })
  try {
    const [code] = await once(child, 'exit')
    expect(code, error).toBe(0)
  } finally {
    child.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})
