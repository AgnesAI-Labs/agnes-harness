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

it('allows synchronous takeover in the reserved worker slot while a cancelled summary dispatcher drains', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-takeover-quota-'))
  configureContextQuota(dir, 2)
  const worker = new URL('../../worker-runtime/src/hosted-sessions.ts', import.meta.url).href
  const host = new URL('../../host/src/runtime/sessions/context-quota.ts', import.meta.url).href
  const script = `import assert from 'node:assert/strict'
    import {openSession, actor} from ${JSON.stringify(new URL('../../core/test/helpers/open-session.ts', import.meta.url).href)}
    import {reservePaidAttempt} from ${JSON.stringify(new URL('../../core/src/orchestrator/context-paid-attempt.ts', import.meta.url).href)}
    import {speculativeSpend} from ${JSON.stringify(new URL('../../core/src/loop/late-receipt.ts', import.meta.url).href)}
    import {acquireContextTransport, configureContextQuota, contextTransportQuota} from ${JSON.stringify(host)}
    import {withCompactionDrain} from ${JSON.stringify(worker)}
    const quota=contextTransportQuota(process.argv[1])
    const context=withCompactionDrain({provider:quota.provider,ports:()=>({sideCallQuota:quota.sideCallQuota})})
    const {sideCallQuota}=context.ports()
    assert.equal(sideCallQuota.hasBackgroundSlot(),true)
    const {session:s}=await openSession({provider:{models:()=>[]},sideCallQuota})
    await s.enqueue('next-turn',{actor,content:[{type:'text',text:'quota fixture'}]})
    await s.acceptInput()
    const binding={logicalId:'quota-recovery',segment:0}
    const effect=s.effects.start({kind:'compaction',replay:'never',slot:'compaction'})
    await s.append([effect.intent,s.ev('x/core/compaction-intent',{effectId:effect.effectId,...binding},{ignorable:true})])
    const drains=new Map(), sent=new Set(), inner=new AbortController()
    const proof=context.provider({physicalSendGate:true,async *infer(wire,opts){
      let end
      const drained=new Promise(resolve=>{end=resolve})
      drains.set(wire.model,end)
      const check=await opts.beforePhysicalSend({attemptId:wire.model,route:'local',model:'fixture',sentHash:'a'.repeat(64)},{drained,signal:wire.model==='inner-only'?inner.signal:undefined})
      check()
      sent.add(wire.model)
    }})
    async function dispatch(id,effectId){
      let permit
      for await (const _ of proof.infer({model:id},{signal:new AbortController().signal,
        beforePhysicalSend:async attempt=>{permit=await sideCallQuota({...attempt,effectId})}})) {}
      permit()
      return permit
    }
    async function paid(id,refuse=false) {
      let release
      try {
        for await (const _ of proof.infer({model:id},{signal:new AbortController().signal,
          beforePhysicalSend:async attempt=>{
            release=await reservePaidAttempt(s,effect.effectId,binding,attempt)
            if(id==='inner-only')inner.abort()
            return ()=>{if(refuse)throw Error('refused at dispatch')}
          }})) {}
      } finally { release?.() }
    }
    const cancelled=await dispatch('old','side:c0:old')
    await assert.rejects(dispatch('competing','side:c0:competing'),{code:'skipped-busy'})
    const full=acquireContextTransport(process.argv[1],'foreground')
    await assert.rejects(paid('full'),{code:'skipped-busy'})
    assert.equal((await s.scan({type:'x/core/compaction-attempt',limit:10})).length,0)
    full()
    await assert.rejects(paid('unsent',true),/refused at dispatch/)
    drains.get('unsent')()
    const [attempt]=await s.scan({type:'x/core/compaction-attempt',limit:10})
    const [proofRow]=await s.scan({type:'x/core/compaction-not-sent',limit:10})
    assert.equal(proofRow.data.attemptId,'unsent')
    assert.deepEqual(proofRow.sourceEventSeqs,[attempt.seq])
    ;(await speculativeSpend(s,binding.logicalId,()=>{})).off()
    await assert.rejects(paid('inner-only'),/physical transport cancelled/)
    assert.equal(sent.has('inner-only'),false)
    const [innerAttempt]=await s.scan({type:'x/core/compaction-attempt',order:'desc',limit:1})
    const [innerProof]=await s.scan({type:'x/core/compaction-not-sent',order:'desc',limit:1})
    assert.equal(innerProof.data.attemptId,'inner-only')
    assert.deepEqual(innerProof.sourceEventSeqs,[innerAttempt.seq])
    drains.get('inner-only')()
    await paid('new')
    assert.deepEqual((await s.scan({type:'x/core/compaction-attempt',limit:10})).map(r=>r.data.ordinal),[1,1,1])
    await assert.rejects(speculativeSpend(s,'unrelated',()=>{}),{code:'E_BUDGET'})
    let proven=false
    cancelled.drained.then(()=>{proven=true})
    drains.get('new')()
    await Promise.resolve()
    assert.equal(proven,false)
    await assert.rejects(dispatch('still-held','side:c0:held'),{code:'skipped-busy'})
    drains.get('old')()
    await cancelled.drained
    const final=await dispatch('another','side:c0:another')
    drains.get('another')()
    await final.drained
    const raw=JSON.stringify({provider:'fixture',account:'local',attemptId:'new',inputTotal:19,output:3})
    const reopened=contextTransportQuota(process.argv[1]).sideCallQuota
    const revision=reopened.receiptWatermark('owner')
    assert.deepEqual(reopened.pendingReceiptEffects('owner'),[])
    sideCallQuota.keepReceipt('owner',effect.effectId,'new',raw)
    sideCallQuota.keepReceipt('owner',effect.effectId,'new',raw)
    assert.equal(reopened.receiptWatermark('owner'),revision+1)
    assert.deepEqual(reopened.pendingReceiptEffects('owner'),[effect.effectId])
    assert.deepEqual(reopened.readReceipts('owner',effect.effectId),[raw])
    assert.deepEqual(reopened.readReceipts('other',effect.effectId),[])
    reopened.ackReceipt('owner',effect.effectId,'new')
    assert.deepEqual(sideCallQuota.pendingReceiptEffects('owner'),[])
    assert.equal(sideCallQuota.receiptWatermark('owner'),revision+1)
    assert.deepEqual(sideCallQuota.readReceipts('owner',effect.effectId),[])
    await s.close()
    configureContextQuota(process.argv[1],1)
    assert.equal(sideCallQuota.hasBackgroundSlot(),false)`
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, dir], {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let error = ''
  child.stderr?.on('data', (chunk) => {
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

it('queues unreserved foreground inference across processes until a busy slot drains', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-cross-proc-queue-'))
  configureContextQuota(dir, 2)
  const module = new URL('../../host/src/runtime/sessions/context-quota.ts', import.meta.url).href
  const code = `import { contextTransportQuota } from ${JSON.stringify(module)}
    const quota = contextTransportQuota(process.argv[1])
    const provider = quota.provider({
      physicalSendGate: true,
      async *infer(wire, options) {
        let onDrain
        const drained = new Promise((resolve) => { onDrain = resolve })
        try {
          const check = await options.beforePhysicalSend({ attemptId: 'cross-fg' }, { drained })
          check()
          process.send('sent')
        } finally {
          onDrain()
        }
      },
    })
    process.send('waiting')
    for await (const _ of provider.infer({}, { signal: new AbortController().signal, beforePhysicalSend: async () => {} })) {}
    setImmediate(() => process.send('done'))`
  const fg = acquireContextTransport(dir, 'foreground')
  let bg: (() => void) | undefined = acquireContextTransport(dir, 'background')
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, dir], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let error = ''
  child.stderr?.on('data', (chunk) => {
    error += chunk
  })
  const exited = once(child, 'exit')
  try {
    expect(await once(child, 'message')).toEqual(['waiting', undefined])
    const sent = once(child, 'message')
    let sentEarly = false
    void sent.then(() => {
      sentEarly = true
    })
    await new Promise((resolve) => setTimeout(resolve, 75))
    expect(sentEarly).toBe(false)
    bg()
    bg = undefined
    expect(await sent).toEqual(['sent', undefined])
    expect(await once(child, 'message')).toEqual(['done', undefined])
    const [code] = await exited
    expect(code, error).toBe(0)
    acquireContextTransport(dir, 'background')()
  } finally {
    bg?.()
    fg()
    child.kill()
    await exited
    rmSync(dir, { recursive: true, force: true })
  }
})
