import { once } from 'node:events'
import { createNativeProvider, createRuntime, openNativeChannel } from '@agnes/cua'
import type { Call, LaunchSpec } from '@agnes/cua-contract'
import { proof, syntheticDesktop, syntheticDevice } from '@agnes/cua-testkit'
import { describe, expect, it, vi } from 'vitest'
import { dispatchMethod } from '../src/dispatch.js'
import { codec } from '../src/native-client/codec.js'
import { refusalFor } from '../src/receipts.js'
import { nativePeer, stop } from './native-peer.js'

const spec: LaunchSpec = {
  platform: 'linux',
  arch: 'x64',
  device: 'd',
  desktop: 'desk',
  helperBuild: '1',
  manifestDigest: 'a'.repeat(64),
  protocol: 2,
}
const ctx: Call = {
  device: 'd',
  desktop: 'desk',
  actor: 'a',
  profile: 'p',
  generation: 'g',
  rootId: 'r',
  session: 's',
  lane: 'l',
  toolUseId: 't',
  cancelEpoch: 0,
  definitionFingerprint: 'f',
  permissionMode: 'app',
}
const signal = new AbortController().signal
const key = Buffer.alloc(32, 42)
const ids = { actionId: 'action', effectId: 'effect' }
const op = {
  request: JSON.stringify({ method: 'listWindows', params: { appHandle: 'a' } }),
  toolUseId: 't',
  operationId: 'op',
  permit: 'signed',
  grantRevision: 2,
  cancelEpoch: 0,
}
const mac = { ...spec, platform: 'darwin' } as const
const wait = {
  ...op,
  operationId: 'wait',
  request: JSON.stringify({
    method: 'wait',
    params: { appHandle: 'a', condition: 'windows', after: 'observation', timeoutMs: 5000 },
  }),
}
const expired = { matched: false, timedOut: true, changed: false }
const write = {
  ...op,
  operationId: 'write',
  request: JSON.stringify({ method: 'typeText', params: { appHandle: 'a', windowId: 'w', text: 'body' } }),
}
function multiplex(fault = '', target: LaunchSpec = mac) {
  return nativePeer(
    target,
    ({ payload }, reply) => {
      const { operationId } = payload as { operationId: string }
      if (operationId === wait.operationId) reply({ result: expired })
      else if (operationId === write.operationId) reply({ result: { dispatched: true } })
      else reply({ result: [] })
    },
    fault,
  )
}
function fixture(fault = '') {
  return nativePeer(
    spec,
    (_, reply) => {
      if (fault !== 'hang') reply({ result: fault === 'bad' ? { injected: true } : [] })
    },
    fault,
  )
}

describe('private native client', () => {
  it.each(['valid', 'out-of-order', 'oversized'] as const)(
    'binds screenshot parts to the pending Mac request (%s)',
    async (scenario) => {
      const data = Buffer.alloc(2 * 1024 * 1024 + Number(scenario === 'oversized'), 0).toString('base64')
      const index = Number(scenario === 'out-of-order')
      const part = 'A'.repeat(160 * 1024)
      const peer = nativePeer(mac, (_, reply) => {
        for (let i = 0; i < 17; i++) reply({ result: { screenshotPart: part, index: i + index } })
        reply({
          result: {
            windowId: '7',
            data: data.slice(17 * part.length),
            mimeType: 'image/png',
            pixelWidth: 10,
            pixelHeight: 10,
            coordinateSpace: 'screenshot-pixels',
            bounds: { x: 0, y: 0, width: 10, height: 10 },
          },
        })
      })
      const conn = await peer.dial(mac, signal)
      try {
        const lease = await conn.open(ctx, signal)
        const request = JSON.stringify({ method: 'screenshot', params: { appHandle: 'a', windowId: '7' } })
        const result = conn.operate(lease, { ...op, request }, signal)
        if (scenario !== 'valid') await expect(result).rejects.toThrow('CONTROL_LOST')
        else {
          const image = await result
          expect(image).toHaveProperty('data', data)
        }
      } finally {
        await conn.dispose()
      }
    },
  )

  it('budgets Mac installation verification before the workspace launch without resending', async () => {
    const peer = nativePeer(mac, (_, reply) =>
      reply({ result: { appHandle: 'a', name: 'Editor', running: true } }),
    )
    const conn = await peer.dial(mac, signal)
    try {
      const lease = await conn.open(ctx, signal)
      const request = JSON.stringify({ method: 'getApp', params: { selector: 'editor' } })
      await conn.operate(lease, { ...op, request }, signal)
      expect(peer.seen).toEqual(['open', 'operate'])
      expect(peer.requests.at(-1)?.header.timeoutMs).toBeGreaterThan(10000)
    } finally {
      await conn.dispose()
    }
  })

  it.each([
    ['mouseMove', 'UNSUPPORTED', 'HOVER_UNAVAILABLE', 'stop'],
    ['selectText', 'AMBIGUOUS', 'TEXT_NOT_FOUND', 'handoff'],
    ['selectText', 'AMBIGUOUS', 'AMBIGUOUS_TEXT', 'handoff'],
  ] as const)('binds %s %s/%s to the reviewed failure', async (method, code, detail, next) => {
    const { ports, probe } = syntheticDesktop(ctx)
    const operate = vi.fn()
    const peer = nativePeer(probe.peer.spec, operate, { code, detail })
    const conn = await peer.dial(probe.peer.spec, signal)
    if (!conn.peer) throw Error('missing authenticated peer')
    probe.change({ connection: conn.peer.connection })
    const runtime = createRuntime(
      {
        ...ports,
        resolveTarget: async () => ({
          ...(await ports.resolveTarget(ctx, { method })),
          ...(method === 'mouseMove' && { semanticHover: true as const }),
        }),
      },
      { ...conn, device: probe.device },
    )
    try {
      const params = { appHandle: 'a', windowId: 'w', snapshotId: 's', elementId: 'e' }
      const ready = await runtime.prepare(
        ctx,
        { method, params: { ...params, ...(method === 'selectText' && { text: 'aa' }) } },
        signal,
      )
      if (ready.kind !== 'write') throw Error(JSON.stringify(ready))
      const commit = proof(ready, ctx)
      const error = await runtime.invokeOnce(ctx, commit, signal).catch((e: unknown) => e)
      expect(error).toMatchObject({ code, next, detail })
      if (!(error instanceof Error)) throw Error('missing native rejection')
      expect(Object.getOwnPropertyDescriptor(error, 'details')?.value).toStrictEqual({
        operationId: ready.operationId,
        connection: conn.peer.connection,
        epoch: ctx.cancelEpoch,
        actionId: commit.actionId,
        effectId: commit.effectId,
        dispatched: false,
      })
      expect(JSON.stringify(error)).not.toContain(detail)
      await expect(runtime.invokeOnce(ctx, commit, signal)).rejects.toThrow()
      expect(peer.seen).toEqual(['open', 'operate'])
      if (method === 'mouseMove') expect(peer.requests.at(-1)?.payload).toMatchObject({ semanticHover: true })
      else expect(peer.requests.at(-1)?.payload).not.toHaveProperty('semanticHover')
      expect(operate).not.toHaveBeenCalled()
      expect(peer.script.dispatches).toEqual([])
    } finally {
      await runtime.close()
    }
  })

  it.each(['hover', 'plain', 'wrong method', 'unsigned', 'bad detail'] as const)(
    'binds pre-dispatch hover evidence to the pending authenticated request (%s)',
    async (mode) => {
      const peer = nativePeer(mac, vi.fn(), {
        code: 'UNSUPPORTED',
        ...(mode !== 'plain' && { detail: mode === 'bad detail' ? 'untrusted text' : 'HOVER_UNAVAILABLE' }),
      })
      const conn = await peer.dial(mac, signal)
      try {
        const lease = await conn.open(ctx, signal)
        const move = { method: 'mouseMove', params: { appHandle: 'a', windowId: 'w', x: 5, y: 8 } }
        const call = {
          ...write,
          ...(mode !== 'wrong method' && { request: JSON.stringify(move) }),
          ...(mode !== 'wrong method' && mode !== 'unsigned' && { semanticHover: true as const }),
        }
        const result = conn.operate(lease, call, signal)
        const valid = mode === 'hover' || mode === 'plain'
        await expect(result).rejects.toThrow(valid ? 'UNSUPPORTED' : 'UNKNOWN_OUTCOME')
        const error = await result.catch((reason) => reason)
        if (mode === 'hover') {
          expect(error).toHaveProperty('detail', 'HOVER_UNAVAILABLE')
          expect(refusalFor(error, lease, call.operationId)?.detail).toBe('HOVER_UNAVAILABLE')
        } else {
          expect(error).not.toHaveProperty('detail')
          expect(refusalFor(error, lease, call.operationId)?.detail).toBeUndefined()
        }
        const forged = Object.assign(Error('UNSUPPORTED'), { detail: 'HOVER_UNAVAILABLE' })
        for (const [owner, id, reason] of [
          [{ ...lease }, call.operationId, error],
          [lease, 'other', error],
          [lease, call.operationId, forged],
        ] as const) {
          expect(refusalFor(reason, owner, id)).toBeUndefined()
        }
        expect(peer.seen).toEqual(['open', 'operate'])
      } finally {
        await conn.dispose()
      }
    },
  )

  it.each([
    ['show', mac, 'STALE_TARGET', 'SHOW_PREFLIGHT_STALE', 'STALE_TARGET'],
    ['show', mac, 'STALE_TARGET', undefined, 'STALE_TARGET'],
    ['show', spec, 'STALE_TARGET', 'SHOW_PREFLIGHT_STALE', 'UNKNOWN_OUTCOME'],
    ['typeText', mac, 'STALE_TARGET', 'SHOW_PREFLIGHT_STALE', 'UNKNOWN_OUTCOME'],
    ['selectText', mac, 'AMBIGUOUS', 'TEXT_NOT_FOUND', 'AMBIGUOUS'],
    ['selectText', mac, 'AMBIGUOUS', undefined, 'AMBIGUOUS'],
    ['selectText', mac, 'UNKNOWN_OUTCOME', undefined, 'UNKNOWN_OUTCOME'],
    ['selectText', mac, 'UNKNOWN_OUTCOME', 'TEXT_NOT_FOUND', 'UNKNOWN_OUTCOME'],
    ['selectText', mac, 'UNSUPPORTED', 'HOVER_UNAVAILABLE', 'UNKNOWN_OUTCOME'],
    ['typeText', mac, 'AMBIGUOUS', 'AMBIGUOUS_TEXT', 'UNKNOWN_OUTCOME'],
    ['selectText', spec, 'AMBIGUOUS', 'TEXT_NOT_FOUND', 'UNKNOWN_OUTCOME'],
  ] as const)('checks %s on %o for %s/%s', async (method, target, code, detail, expected) => {
    const peer = nativePeer(target, vi.fn(), { code, ...(detail && { detail }) })
    const conn = await peer.dial(target, signal)
    try {
      const lease = await conn.open(ctx, signal)
      const params = { appHandle: 'a', windowId: 'w', snapshotId: 's', elementId: 'e', text: 'aa' }
      const request =
        method === 'show'
          ? JSON.stringify({ method, params: { appHandle: 'a', windowId: 'w' } })
          : method === 'selectText'
            ? JSON.stringify({ method, params })
            : write.request
      const result = conn.operate(lease, { ...write, request }, signal)
      await expect(result).rejects.toThrow(expected)
      const error = await result.catch((reason) => reason)
      const forged = Object.assign(Error('AMBIGUOUS'), { detail: 'TEXT_NOT_FOUND' })
      const stale = Object.assign(Error('STALE_TARGET'), { detail: 'SHOW_PREFLIGHT_STALE' })
      expect(refusalFor(forged, lease, write.operationId)).toBeUndefined()
      expect(refusalFor(stale, lease, write.operationId)).toBeUndefined()
      expect(refusalFor(error, { ...lease }, write.operationId)).toBeUndefined()
      expect(refusalFor(error, lease, 'other')).toBeUndefined()
      const native = refusalFor(error, lease, write.operationId)
      if ((expected === 'AMBIGUOUS' || expected === 'STALE_TARGET') && detail) {
        expect(error).toHaveProperty('detail', detail)
        expect(JSON.stringify(error)).not.toContain(detail)
        expect(native).toMatchObject({ code, detail })
      } else {
        expect(native?.detail).toBeUndefined()
        expect(error).not.toHaveProperty('detail')
      }
      expect(peer.seen).toEqual(['open', 'operate'])
    } finally {
      await conn.dispose()
    }
  })

  it.each([
    ['revoked', { code: 'STALE_TARGET', detail: 'SHOW_PREFLIGHT_STALE' }],
    ['wrong phase', { code: 'DESKTOP_QUEUE_TIMEOUT', phase: 'close' }],
    ['wrong phase', { code: 'READBACK_FAILED', phase: 'open' }],
    ['wrong phase', { code: 'PARTIAL', phase: 'close' }],
    ['revoked', { code: 'READBACK_FAILED' }],
    ['revoked', { code: 'PARTIAL' }],
    ['retarget', { code: 'STALE_TARGET', detail: 'SHOW_PREFLIGHT_STALE' }],
  ] as const)('rejects native receipt evidence outside its reviewed scope (%s %j)', async (mode, fault) => {
    const peer = nativePeer(mac, vi.fn(), fault)
    const conn = await peer.dial(mac, signal)
    try {
      const lease = await conn.open(ctx, signal)
      const show = { method: 'show', params: { appHandle: 'a', windowId: 'w' } } as const
      const release = peer.hold('operate')
      const result = dispatchMethod(
        {
          ...conn,
          operate(owner, call, abort, view) {
            const request =
              mode === 'retarget'
                ? JSON.stringify({ ...show, params: { ...show.params, windowId: 'other' } })
                : call.request
            return conn.operate(owner, { ...call, request, permit: 'signed-once' }, abort, view)
          },
        },
        lease,
        show,
        write,
        signal,
        undefined,
        ids,
      )
      if (mode === 'revoked') peer.script.revoke(lease)
      if (peer.seen.includes('operate')) release()
      const error = await result.catch((e: unknown) => e)
      if (mode === 'retarget') {
        expect(error).toMatchObject({ code: 'INVALID_REQUEST', details: { dispatched: false } })
        expect(peer.seen).toEqual(['open'])
      } else {
        expect(error).toMatchObject({ code: 'UNKNOWN_OUTCOME', details: ids })
        expect(error).not.toHaveProperty('details.dispatched')
      }
      expect(error).not.toHaveProperty('detail')
    } finally {
      await conn.dispose()
    }
  })

  it.each([
    ['BACKGROUND_RESTORE_UNAVAILABLE', 'reobserve'],
    ['WINDOW_CHANGED', 'reobserve'],
    ['WINDOW_UNAVAILABLE', 'reobserve'],
    ['STALE_SNAPSHOT', 'reobserve'],
  ] as const)('treats %s as an authenticated pre-dispatch failure', async (code, next) => {
    const peer = nativePeer(mac, vi.fn(), { code })
    const conn = await peer.dial(mac, signal)
    try {
      const lease = await conn.open(ctx, signal)
      const show = { method: 'show', params: { appHandle: 'a' } } as const
      const request = { ...write, request: JSON.stringify(show) }
      const error = await dispatchMethod(conn, lease, show, request, signal, undefined, ids).catch(
        (e: unknown) => e,
      )
      expect(error).toMatchObject({ code, next, details: { ...ids, dispatched: false } })
    } finally {
      await conn.dispose()
    }
  })

  it.each(['preserve', 'strip', 'swap'])(
    'binds Enter to the reviewed write before encoding (%s)',
    async (mode) => {
      const peer = nativePeer(mac, (_, reply) => reply({ result: { dispatched: true } }))
      const conn = await peer.dial(mac, signal)
      try {
        const lease = await conn.open(ctx, signal)
        const proof = { ...write, fieldWrite: 'original' }
        const result = dispatchMethod(
          {
            ...conn,
            operate(owner, request, abort, view) {
              const signed = {
                ...request,
                permit: 'signed-once',
                fieldWrite: mode === 'swap' ? 'other' : 'original',
              } as typeof request & { fieldWrite?: string }
              if (mode === 'strip') delete signed.fieldWrite
              return conn.operate(owner, signed, abort, view)
            },
          },
          lease,
          { method: 'pressKey', params: { appHandle: 'a', windowId: 'w', key: 'Enter' } },
          proof,
          signal,
          { platform: 'darwin' },
          ids,
        )
        if (mode === 'preserve') {
          await expect(result).resolves.toEqual({ dispatched: true })
          expect(peer.requests.at(-1)?.payload).not.toHaveProperty('fieldWrite')
        } else {
          await expect(result).rejects.toMatchObject({ details: { dispatched: false } })
          expect(peer.seen).not.toContain('operate')
        }
      } finally {
        await conn.dispose()
      }
    },
  )

  it.each(['preserve', 'strip', 'add'])(
    'binds reopen focus before encoding the Mac request (%s)',
    async (mode) => {
      const receipt = { dispatched: true, windowId: null, foregroundChanged: true }
      const peer = nativePeer(mac, (_, reply) => reply({ result: receipt }))
      const conn = await peer.dial(mac, signal)
      try {
        const lease = await conn.open(ctx, signal)
        const proof = { ...write, allowReopen: true as const, ...(mode !== 'add' && { reopenFocus: true }) }
        const result = dispatchMethod(
          {
            ...conn,
            operate(owner, request, abort, view) {
              const signed = {
                ...request,
                permit: 'signed-once',
                ...(mode !== 'strip' && { reopenFocus: true }),
              }
              if (mode === 'strip') delete signed.reopenFocus
              return conn.operate(owner, signed, abort, view)
            },
          },
          lease,
          { method: 'show', params: { appHandle: 'a' } },
          proof,
          signal,
          { platform: 'darwin' },
          ids,
        )
        if (mode === 'preserve') {
          await expect(result).resolves.toEqual(receipt)
          expect(peer.requests.at(-1)?.payload).toMatchObject({ allowReopen: true, permit: 'signed-once' })
          expect(peer.requests.at(-1)?.payload).not.toHaveProperty('reopenFocus')
        } else {
          await expect(result).rejects.toMatchObject({ details: { dispatched: false } })
          expect(peer.seen).not.toContain('operate')
        }
      } finally {
        await conn.dispose()
      }
    },
  )

  it.each(['preserve', 'add', 'strip', 'retarget', 'windows'])(
    'checks the original menu paste authorization before the wire boundary (%s)',
    async (mode) => {
      const target = mode === 'windows' ? ({ ...spec, platform: 'win32' } as const) : mac
      const peer = nativePeer(target, (_, reply) => reply({ result: { dispatched: true } }))
      const conn = await peer.dial(target, signal)
      try {
        const lease = await conn.open(ctx, signal)
        const operation = {
          method: 'paste',
          params: { appHandle: 'a', windowId: 'w', text: 'body' },
        } as const
        const result = dispatchMethod(
          {
            ...conn,
            operate(owner, request, abort, view) {
              const changed = { ...request, permit: 'signed-once' }
              if (mode === 'strip') delete changed.menuPaste
              if (mode === 'add') changed.menuPaste = true
              if (mode === 'retarget')
                changed.request = JSON.stringify({
                  ...operation,
                  params: { ...operation.params, windowId: 'b' },
                })
              return conn.operate(owner, changed, abort, view)
            },
          },
          lease,
          operation,
          { ...write, ...(mode !== 'add' && { menuPaste: true as const }) },
          signal,
          { platform: target.platform },
          ids,
        )
        if (mode === 'preserve') {
          await expect(result).resolves.toEqual({ dispatched: true })
          expect(peer.requests.at(-1)?.payload).toMatchObject({ menuPaste: true, permit: 'signed-once' })
        } else {
          await expect(result).rejects.toThrow()
          expect(peer.seen).not.toContain('operate')
          await expect(result).rejects.toMatchObject({ details: { dispatched: false } })
        }
      } finally {
        await conn.dispose()
      }
    },
  )

  it('discards a late hover refusal without taking down the sibling lease', async () => {
    const peer = nativePeer(mac, vi.fn(), { code: 'UNSUPPORTED', detail: 'HOVER_UNAVAILABLE' })
    const conn = await peer.dial(mac, signal)
    try {
      const lease = await conn.open(ctx, signal)
      const sibling = await conn.open({ ...ctx, session: 'other' }, signal)
      const release = peer.hold('operate')
      const request = JSON.stringify({
        method: 'mouseMove',
        params: { appHandle: 'a', windowId: 'w', x: 5, y: 8 },
      })
      const pending = conn.operate(lease, { ...write, request, semanticHover: true }, signal)
      const unknown = expect(pending).rejects.toThrow('UNKNOWN_OUTCOME')
      await conn.close(lease, signal)
      await unknown
      release()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(conn.peer?.closed.aborted).toBe(false)
      await expect(conn.close(sibling, signal)).resolves.toEqual({ ...stop, epoch: sibling.epoch })
    } finally {
      await conn.dispose()
    }
  })

  it('binds the live list to one Mac action and lease without exposing unchecked reads', async () => {
    const { device } = syntheticDevice(ctx, 'darwin')
    const params = { appHandle: 'a', windowId: 'w', snapshotId: 's', elementId: 'e' }
    const action = { method: 'performAction', params: { ...params, action: 'AXPress' } } as const
    let names = ['AXPress', 'AXPick']
    let revision = 'macos-ax-1'
    let whileListing: (() => void) | undefined
    let writable = true
    let replacement = true
    let malformed = false
    let contained = false
    const setter = 'AXTextArea.AXValue.Set'
    const peer = nativePeer(mac, ({ payload }, reply) => {
      if (
        !payload ||
        typeof payload !== 'object' ||
        !('request' in payload) ||
        typeof payload.request !== 'string'
      )
        throw Error('missing request')
      expect(JSON.parse(payload.request)).toEqual({ method: 'listActions', params })
      whileListing?.()
      reply({ result: names })
    })
    const channel = await openNativeChannel(
      {
        owner: ctx,
        target: mac,
        current: () => true,
        revision: () => op.grantRevision,
        capabilities: device.capabilities,
        provider: (authority) => ({
          ...createNativeProvider('darwin', device.capabilities, async (spec, abort) => {
            const raw = await peer.dial(spec, abort)
            return {
              ...raw,
              device,
              async operate(lease, signed, active, view) {
                if (!authority.consumeMethod(lease, signed)) throw Error('DENIED')
                return raw.operate(lease, signed, active, view)
              },
            }
          }),
          nativeActionScope(binding, lease, grant, request) {
            if (!contained || request.action !== 'VendorPreview') return
            expect(binding.schemaRevision).toBe(revision)
            expect(lease.epoch).toBe(ctx.cancelEpoch)
            expect(grant).toBe(op.grantRevision)
            return {
              installation: '1'.repeat(64),
              version: '2'.repeat(64),
              process: '3'.repeat(64),
              allowedEffect: 'Only the isolated panel state may change',
            }
          },
          actionCatalog: (providerBuild) => ({
            platform: 'darwin',
            providerBuild,
            ruleVersion: revision,
            route(name) {
              if (name === setter) return 'attribute'
              return name === 'AXPress' ? 'known' : name === 'VendorPreview' ? 'native' : undefined
            },
            acceptsArgument: (name, value) => writable && name === setter && typeof value === 'string',
            effect: (name) => (name === setter && replacement ? 'setValue' : undefined),
            lookup(name) {
              const hasValue = name === setter
              return {
                type: 'object',
                properties: { argument: hasValue || malformed ? { type: 'string' } : { not: {} } },
                required: hasValue ? ['argument'] : [],
                additionalProperties: false,
              }
            },
          }),
        }),
      },
      signal,
    )
    try {
      await expect(channel.operate({ method: 'listActions', params }, 't', 'op', signal)).rejects.toThrow()
      const valid = await channel.resolveAction(action, signal)
      expect(valid).toEqual({
        actionRef: '2a4fc68b351eda226a63d537d532e67ffa63ccc362c6016a6effd2dee956798f',
        schemaRevision: 'macos-ax-1',
      })
      names.reverse()
      expect(await channel.resolveAction(action, signal)).toEqual(valid)
      names.push('AXShowMenu')
      expect(await channel.resolveAction(action, signal)).not.toEqual(valid)
      names.push(setter)
      const edit = { ...action, params: { ...params, action: setter, argument: 'draft' } }
      await expect(channel.resolveAction(edit, signal)).resolves.toMatchObject({ schemaRevision: revision })
      whileListing = () => {
        writable = false
      }
      await expect(channel.resolveAction(edit, signal)).rejects.toThrow('STALE_TARGET')
      writable = true
      whileListing = () => {
        replacement = false
      }
      await expect(channel.resolveAction(edit, signal)).rejects.toThrow('STALE_TARGET')
      malformed = true
      await expect(channel.resolveAction(action, signal)).rejects.toThrow('INVALID_RESULT')
      malformed = false
      whileListing = () => {
        revision = 'macos-ax-2'
      }
      await expect(channel.resolveAction(action, signal)).rejects.toThrow('STALE_TARGET')
      for (const name of ['VendorPreview', 'MissingClassification']) {
        names = [name]
        await expect(
          channel.resolveAction({ ...action, params: { ...params, action: name } }, signal),
        ).rejects.toThrow('UNVERIFIED')
      }
      contained = true
      names = ['VendorPreview']
      const vendor = { ...action, params: { ...params, action: 'VendorPreview' } }
      await expect(channel.resolveAction(vendor, signal)).resolves.toMatchObject({
        native: { version: '2'.repeat(64) },
      })
      names = ['AXPress']
      await expect(channel.resolveAction(vendor, signal)).rejects.toThrow('STALE_TARGET')
      for (names of [[], ['AXPick'], ['AXPress', 'AXPress'], ['AXPress', 'AXPr\u0435ss']])
        await expect(channel.resolveAction(action, signal)).rejects.toThrow('STALE_TARGET')
      await expect(
        channel.resolveAction({ ...action, params: { ...action.params, argument: null } }, signal),
      ).rejects.toThrow('INVALID_REQUEST')
    } finally {
      await channel.close()
    }
  })

  it.each(
    (['darwin', 'win32'] as const).flatMap((platform) =>
      [true, false].map((adopted) => ({ platform, adopted })),
    ),
  )(
    'carries only reviewed $platform variants without changing Wire v2 (adopted=$adopted)',
    async ({ platform, adopted }) => {
      const target = { ...spec, platform }
      const window = { appHandle: 'a', windowId: 'w' }
      const request =
        platform === 'darwin'
          ? ({ method: 'getState', params: { ...window, cursor: 'page' } } as const)
          : ({
              method: 'scroll',
              params: { ...window, x: 1, y: 2, deltaLinesX: 0, deltaLinesY: 1, useSystemInput: true },
            } as const)
      const result =
        platform === 'darwin'
          ? { ...window, snapshotId: 's', windows: [], tree: '', truncated: true, nextCursor: 'more' }
          : { dispatched: true }
      const { request: _, ...baseProof } = op
      const proof = platform === 'darwin' ? { ...baseProof, stateBytes: 4096 } : baseProof
      const peer = nativePeer(target, ({ payload }, reply) => {
        expect(payload).toEqual({ ...proof, request: JSON.stringify(request) })
        reply({ result })
      })
      const { device } = syntheticDevice(ctx, platform)
      const channel = adopted
        ? await openNativeChannel(
            {
              owner: ctx,
              current: () => true,
              revision: () => proof.grantRevision,
              target,
              capabilities: device.capabilities,
              provider: (authority) =>
                createNativeProvider(platform, device.capabilities, async (spec, abort) => {
                  const raw = await peer.dial(spec, abort)
                  return {
                    ...raw,
                    device,
                    async operate(lease, signed, active, scope) {
                      if (!authority.consumeMethod(lease, signed)) throw Error('DENIED')
                      return raw.operate(lease, signed, active, scope)
                    },
                  }
                }),
            },
            signal,
          )
        : undefined
      const conn = channel?.connection ?? (await peer.dial(target, signal))
      try {
        const lease = await conn.open(ctx, signal)
        const dispatch = (view?: Parameters<typeof dispatchMethod>[5]) =>
          dispatchMethod(conn, lease, request, proof, signal, view)
        const scope = { platform, statePages: true, systemInput: ['scroll'] } as const
        for (const stateBytes of [0, -1, 1.5, 1048577, ...(platform === 'win32' ? [4096] : [])]) {
          await expect(
            dispatchMethod(conn, lease, request, { ...baseProof, stateBytes }, signal, scope),
          ).rejects.toThrow('INVALID_REQUEST')
        }
        await expect(dispatch()).rejects.toThrow('INVALID_REQUEST')
        await expect(
          dispatch({
            platform: platform === 'darwin' ? 'win32' : 'darwin',
            statePages: true,
            systemInput: ['scroll'],
          }),
        ).rejects.toThrow()
        expect(peer.seen).not.toContain('operate')
        await expect(
          dispatch(
            platform === 'darwin' ? { platform, statePages: true } : { platform, systemInput: ['scroll'] },
          ),
        ).resolves.toEqual(result)
        await conn.close(lease, signal)
      } finally {
        await conn.dispose()
      }
    },
  )

  it('fails before open on bad peer identity or key proof', async () => {
    for (const fault of ['auth', 'identity']) {
      const f = fixture(fault)
      if (fault === 'identity') f.transport.verifiedPeer = { ...spec, desktop: 'other' }
      await expect(f.dial(spec, signal)).rejects.toThrow('CONTROL_LOST')
      expect(f.closed).toHaveBeenCalled()
      expect(f.transport.pairingKey.every((v) => v === 0)).toBe(true)
    }
  })
  it('authenticates bytes with independent lane, direction, session and replay counters', () => {
    const salt = Buffer.alloc(32, 7)
    const host = codec(key, salt, 'work', 'host')
    const frame = host
      .seal({ kind: 'response', ok: true, seq: 1, requestId: 'req', payload: 'confidential' })
      .subarray(4)
    expect(frame.includes('confidential')).toBe(false)
    const peer = codec(key, salt, 'work', 'helper')
    expect(peer.open(frame)).toMatchObject({ payload: 'confidential' })
    for (const bad of [
      peer,
      host,
      codec(key, salt, 'control', 'helper'),
      codec(key, Buffer.alloc(32), 'work', 'helper'),
    ]) {
      expect(() => bad.open(frame)).toThrow()
    }
    const changed = JSON.parse(frame.toString())
    changed.body = (changed.body[0] === 'A' ? 'B' : 'A') + changed.body.slice(1)
    expect(() => codec(key, salt, 'work', 'helper').open(Buffer.from(JSON.stringify(changed)))).toThrow()
  })
  it('carries method parameters and bare results on a live Mac lease', async () => {
    const request = JSON.stringify({ method: 'listWindows', params: { appHandle: 'a' } })
    const call = {
      request,
      toolUseId: 'read-1',
      operationId: 'op',
      grantRevision: 1,
      cancelEpoch: 0,
      permit: 'signed',
    }
    const peer = nativePeer(mac, ({ header, payload }, reply) => {
      expect(header.method).toBe('operate')
      expect(payload).toEqual(call)
      reply({ result: [] })
    })
    const conn = await peer.dial(mac, signal)
    try {
      const lease = await conn.open(ctx, signal)
      await expect(conn.operate(lease, { ...call, cancelEpoch: 1 }, signal)).rejects.toThrow()
      await expect(conn.operate(lease, { ...call, stateBytes: 4096 }, signal)).rejects.toThrow()
      expect(peer.seen).not.toContain('operate')
      await expect(conn.operate(lease, call, signal)).resolves.toEqual([])
      await conn.close(lease, signal)
      await expect(conn.operate(lease, call, signal)).rejects.toThrow()
    } finally {
      await conn.dispose()
    }
  })

  it('checks escaped UTF-8 bytes before publishing a getState result', async () => {
    const window = { appHandle: 'a', windowId: 'w' }
    const result = { ...window, snapshotId: 's', windows: [], tree: '界🪶"\n', truncated: false }
    const stateBytes = Buffer.byteLength(JSON.stringify(result))
    const peer = nativePeer(mac, (_, reply) => reply({ result }))
    const conn = await peer.dial(mac, signal)
    try {
      const lease = await conn.open(ctx, signal)
      const call = { ...op, request: JSON.stringify({ method: 'getState', params: window }), stateBytes }
      const scope = { platform: 'darwin', statePages: true } as const
      await expect(conn.operate(lease, call, signal, scope)).resolves.toEqual(result)
      await expect(
        conn.operate(lease, { ...call, stateBytes: stateBytes - 1 }, signal, scope),
      ).rejects.toThrow()
    } finally {
      await conn.dispose()
    }
  })

  it('limits feedback controls to live Mac leases on the authenticated control lane', async () => {
    const peer = nativePeer(mac, () => {
      throw Error('unexpected work')
    })
    const conn = await peer.dial(mac, signal)
    const lease = await conn.open(ctx, signal)
    try {
      if (!conn.feedback) throw Error('missing feedback control')
      const begin = { method: 'turn.begin', turn: 'turn', animation: false } as const
      await expect(conn.feedback({ ...lease, id: 'other' }, begin)).rejects.toThrow()
      await conn.feedback(lease, begin)
      await conn.feedback(lease, { method: 'feedback.preference', turn: 'turn', animation: true })
      await conn.feedback(lease, { method: 'feedback.keepAlive', turn: 'turn' })
      await conn.feedback(lease, { method: 'turn.end', turn: 'turn' })
      await conn.close(lease, signal)
      await expect(conn.feedback(lease, begin)).rejects.toThrow()
    } finally {
      await conn.dispose()
    }
  })

  it('delivers validated visual instructions from the helper without affecting execution', async () => {
    const peer = nativePeer(mac, () => {
      throw Error('unexpected work')
    })
    const conn = await peer.dial(mac, signal)
    try {
      const first = new Promise((resolve) => {
        if (!conn.onVisual) throw Error('missing visual listener')
        const stop = conn.onVisual((event) => {
          stop()
          resolve(event)
        })
      })
      peer.event({ kind: 'light', owner: 'turn', window: '7' })
      await expect(first).resolves.toEqual({ kind: 'light', owner: 'turn', window: '7' })
    } finally {
      await conn.dispose()
    }
  })

  it('lets another lease write once and clean up ahead of a wait and a pending control', async () => {
    const peer = multiplex()
    const c = await peer.dial(mac, signal)
    try {
      const a = await c.open(ctx, signal)
      const b = await c.open({ ...ctx, session: 'other' }, signal)
      const finishWait = peer.hold('operate')
      const waiting = c.operate(a, wait, signal).catch((error) => error)
      const finishFeedback = peer.hold('feedback.keepAlive')
      if (!c.feedback) throw Error('missing feedback control')
      const feedback = c.feedback(a, { method: 'feedback.keepAlive', turn: 'turn' }).catch((error) => error)
      await expect(c.operate(b, write, signal)).resolves.toEqual({ dispatched: true })
      await expect(c.operate(b, write, signal)).rejects.toThrow('INVALID_REQUEST')
      expect(peer.script.dispatches).toEqual([wait.operationId, write.operationId])
      await expect(c.interrupt({ leaseId: b.id, epoch: 1 }, 'revoke', signal)).resolves.toEqual(stop)
      await expect(c.close(b, signal)).resolves.toEqual(stop)
      expect(peer.requests.filter((x) => x.header.leaseId === b.id).map((x) => x.header.method)).toEqual([
        'operate',
        'revoke',
        'close',
      ])
      finishFeedback()
      finishWait()
      await expect(feedback).resolves.toBeUndefined()
      await expect(waiting).resolves.toEqual(expired)
      await expect(c.close(a, signal)).resolves.toEqual({ ...stop, epoch: a.epoch })
    } finally {
      await c.dispose()
    }
  })

  it('reclaims a late open and keeps an aborted close local to its lease', async () => {
    const peer = multiplex()
    const c = await peer.dial(mac, signal)
    try {
      const finishOpen = peer.hold('open')
      const opening = new AbortController()
      const late = c.open(ctx, opening.signal)
      opening.abort()
      await expect(late).rejects.toThrow('CANCELLED')
      await expect(c.open(ctx, signal)).rejects.toThrow('RESOURCE_BUSY')
      const b = await c.open({ ...ctx, lane: 'other' }, signal)
      const finishReclaim = peer.hold('close')
      finishOpen()
      await expect(c.operate(b, op, signal)).resolves.toEqual([])
      expect(peer.requests.filter((x) => x.header.method === 'close').map((x) => x.header.leaseId)).toEqual([
        'lease',
      ])
      await expect(c.open(ctx, signal)).rejects.toThrow('RESOURCE_BUSY')
      finishReclaim()
      // Wait for the control lane to consume the reclamation receipt before reusing its owner.
      if (!c.feedback) throw Error('missing feedback control')
      await c.feedback(b, { method: 'feedback.keepAlive', turn: 'turn' })
      const finishClose = peer.hold('close')
      const closing = new AbortController()
      const done = c.close(b, closing.signal)
      closing.abort()
      await expect(done).rejects.toThrow('CANCELLED')
      await expect(c.close({ ...b, epoch: 99 }, signal)).rejects.toThrow()
      const a = await c.open(ctx, signal)
      await expect(c.operate(a, write, signal)).resolves.toEqual({ dispatched: true })
      finishClose()
      await expect(c.close(b, signal)).resolves.toEqual({ ...stop, epoch: b.epoch })
      expect(peer.seen.filter((method) => method === 'close')).toHaveLength(2)
    } finally {
      await c.dispose()
    }
  })

  it.each(['late', 'missing'])(
    'drains a cancelled wait with a %s reply without expiring its sibling',
    async (mode) => {
      vi.useFakeTimers()
      const peer = multiplex()
      const c = await peer.dial(mac, signal)
      try {
        const a = await c.open(ctx, signal)
        const b = await c.open({ ...ctx, session: 'other' }, signal)
        const finish = peer.hold('operate')
        const acknowledge = peer.hold('cancel')
        const controller = new AbortController()
        const pending = c.operate(a, wait, controller.signal)
        controller.abort()
        await expect(pending).rejects.toThrow('CANCELLED')
        const scope = { leaseId: a.id, epoch: 1 }
        const observer = new AbortController()
        const interrupted = c.interrupt(scope, 'cancel', observer.signal)
        observer.abort()
        await expect(interrupted).rejects.toThrow('CANCELLED')
        await expect(c.operate(b, op, signal)).resolves.toEqual([])
        acknowledge()
        await expect(c.interrupt(scope, 'cancel', signal)).resolves.toEqual(stop)
        await expect(c.close(a, signal)).resolves.toEqual(stop)
        expect(peer.requests.filter((x) => x.header.method === 'cancel').map((x) => x.payload)).toEqual([
          scope,
        ])
        if (mode === 'late') finish()
        await vi.advanceTimersByTimeAsync(10001)
        await expect(c.operate(a, op, signal)).rejects.toThrow()
        await expect(c.operate(b, write, signal)).resolves.toEqual({ dispatched: true })
        expect(c.peer?.closed.aborted).toBe(false)
      } finally {
        await c.dispose()
        vi.useRealTimers()
      }
    },
  )

  describe.each([mac, { ...spec, platform: 'win32' } as const])('authenticated $platform peer', (target) => {
    it.each(['sendKeyEvent', 'toggleMouse'] as const)(
      'pins %s to the owning lease, window and mechanism until a verified release',
      async (method) => {
        const peer = nativePeer(target, (_, reply) => reply({ result: { dispatched: true } }))
        const conn = await peer.dial(target, signal)
        const owner = await conn.open(ctx, signal)
        const sibling = await conn.open({ ...ctx, session: 'other' }, signal)
        let id = 0
        const input = (lease: typeof owner, direction: 'down' | 'up', windowId = 'w', system = false) => {
          const key = method === 'toggleMouse' ? { mouseButton: 'left' } : { key: 'shift' }
          const params = {
            appHandle: 'a',
            windowId,
            ...key,
            direction,
            ...(system && { useSystemInput: true }),
          }
          const request = JSON.stringify({ method, params })
          return conn.operate(lease, { ...write, operationId: String(++id), request }, signal, {
            platform: target.platform,
            systemInput: [method],
          })
        }
        try {
          await expect(input(owner, 'up')).rejects.toThrow('INVALID_REQUEST')
          await input(owner, 'down')
          await expect(input(owner, 'down')).rejects.toThrow('RESOURCE_BUSY')
          await expect(input(sibling, 'down')).rejects.toThrow('RESOURCE_BUSY')
          await expect(input(sibling, 'up')).rejects.toThrow('DENIED')
          await expect(input(owner, 'up', 'other')).rejects.toThrow('DENIED')
          await expect(input(owner, 'up', 'w', true)).rejects.toThrow('DENIED')
          await expect(conn.operate(sibling, write, signal)).rejects.toThrow('RESOURCE_BUSY')
          expect(peer.script.dispatches).toEqual(['2'])
          await input(owner, 'up')
          await expect(input(owner, 'up')).rejects.toThrow('INVALID_REQUEST')
          await input(owner, 'down')
          await conn.interrupt({ leaseId: owner.id, epoch: 1 }, 'cancel', signal)
          await input(sibling, 'down')
          await input(sibling, 'up')
          expect(peer.script.dispatches).toEqual(['2', '8', '10', '11', '12'])
          await conn.close(owner, signal)
          await conn.close(sibling, signal)
        } finally {
          await conn.dispose()
        }
      },
    )

    it.each(['cancel', 'revoke', 'lost up', 'unclean', 'queue'] as const)(
      'retains the owner and attests the %s boundary through dispatchMethod',
      async (mode) => {
        const peer = nativePeer(target, (_, reply) => reply({ result: { dispatched: true } }))
        const conn = await peer.dial(target, signal)
        const lease = await conn.open(ctx, signal)
        const input = (direction: 'down' | 'up', operationId: string, revision = 2) => {
          const params = { appHandle: 'a', windowId: 'w', key: 'shift', direction }
          const proof = { ...write, operationId, grantRevision: revision }
          return dispatchMethod(
            conn,
            lease,
            { method: 'sendKeyEvent', params },
            proof,
            signal,
            undefined,
            ids,
          )
        }
        try {
          await expect(input('down', 'press')).resolves.toStrictEqual({ dispatched: true })
          for (const [direction, revision, reason] of [
            ['down', 2, 'RESOURCE_BUSY'],
            ['up', 3, 'DENIED'],
          ] as const) {
            const denied = input(direction, reason, revision)
            await expect(denied).rejects.toMatchObject({
              code: reason,
              details: { ...ids, operationId: reason, dispatched: false },
            })
            expect(conn.peer?.inputIsolation?.aborted).toBe(false)
          }
          if (mode === 'lost up' || mode === 'queue') {
            peer.script.inject('release', mode === 'queue' ? 'DESKTOP_QUEUE_TIMEOUT' : 'lost-receipt')
            const up = input('up', 'release')
            await expect(up).rejects.toThrow(mode === 'queue' ? 'DESKTOP_QUEUE_TIMEOUT' : 'UNKNOWN_OUTCOME')
            if (mode === 'queue') {
              await expect(up).rejects.toMatchObject({ details: { ...ids, dispatched: false } })
              expect(conn.peer?.inputIsolation?.aborted).toBe(false)
              await expect(input('up', 'reviewed-release')).resolves.toStrictEqual({ dispatched: true })
              expect(peer.script.dispatches).toEqual(['press', 'reviewed-release'])
            } else {
              await expect(up).rejects.toMatchObject({ details: ids })
              await expect(up).rejects.not.toHaveProperty('details.dispatched')
              expect(peer.script.dispatches).toEqual(['press', 'release'])
            }
          } else {
            if (mode === 'unclean') peer.script.failCleanup(lease)
            const reason = mode === 'revoke' ? 'revoke' : 'cancel'
            if (reason === 'revoke') peer.script.revoke(lease)
            const stop = await conn.interrupt({ leaseId: lease.id, epoch: 1 }, reason, signal)
            expect(stop.cleanup).toBe(mode === 'unclean' ? 'failed' : 'clear')
            await expect(input('up', 'retired')).rejects.toThrow()
            expect(peer.seen).toEqual(['open', 'operate', reason])
            expect(peer.script.dispatches).toEqual(['press'])
          }
          expect(conn.peer?.inputIsolation?.aborted).toBe(mode === 'lost up' || mode === 'unclean')
        } finally {
          await conn.dispose()
        }
      },
    )

    it.each(['lost reply', 'partial', 'failed cleanup', 'revoked queue refusal'] as const)(
      'drains an uncertain down on %s',
      async (mode) => {
        const peer = multiplex('', target)
        const conn = await peer.dial(target, signal)
        const lease = await conn.open(ctx, signal)
        const params = { appHandle: 'a', windowId: 'w', key: 'shift', direction: 'down' }
        const revoked = mode === 'revoked queue refusal'
        const release = revoked ? peer.hold('operate') : undefined
        peer.script.inject(
          write.operationId,
          revoked ? 'DESKTOP_QUEUE_TIMEOUT' : mode === 'lost reply' ? 'lost-receipt' : 'PARTIAL',
        )
        if (mode === 'failed cleanup') peer.script.failCleanup(lease)
        try {
          const pending = conn.operate(
            lease,
            { ...write, request: JSON.stringify({ method: 'sendKeyEvent', params }) },
            signal,
          )
          if (release) {
            peer.script.revoke(lease)
            release()
          }
          await expect(pending).rejects.toThrow(
            revoked || mode === 'lost reply' ? 'UNKNOWN_OUTCOME' : 'PARTIAL',
          )
          expect(peer.script.dispatches).toEqual(revoked ? [] : [write.operationId])
          expect(conn.peer?.inputIsolation?.aborted).toBe(mode === 'lost reply' || mode === 'failed cleanup')
          if (mode !== 'lost reply') expect(peer.seen).toEqual(['open', 'operate', 'cancel'])
        } finally {
          await conn.dispose()
        }
      },
    )

    it('isolates input on an unresolved held key after disconnect', async () => {
      const peer = nativePeer(target, (_, reply) => reply({ result: { dispatched: true } }))
      const conn = await peer.dial(target, signal)
      const lease = await conn.open(ctx, signal)
      const params = { appHandle: 'a', windowId: 'w', key: 'shift', direction: 'down' }
      await conn.operate(
        lease,
        { ...write, request: JSON.stringify({ method: 'sendKeyEvent', params }) },
        signal,
      )
      await conn.dispose()
      expect(conn.peer?.inputIsolation?.aborted).toBe(true)
    })

    it.each(['STALE_TARGET', 'USER_BUSY', 'DESKTOP_QUEUE_TIMEOUT', 'DENIED', 'CONTROL_LOST'] as const)(
      'returns an authenticated %s refusal before dispatch and forbids replay',
      async (code) => {
        const peer = multiplex('', target)
        const c = await peer.dial(target, signal)
        try {
          const lease = await c.open(ctx, signal)
          peer.script.inject(write.operationId, code)
          // An authenticated code alone does not establish non-dispatch.
          const result = c.operate(lease, write, signal)
          await expect(result).rejects.toThrow(code === 'CONTROL_LOST' ? 'UNKNOWN_OUTCOME' : code)
          const response = await result.catch((error) => error)
          const refusal = refusalFor(response, lease, write.operationId)
          expect(refusal?.code).toBe(code === 'CONTROL_LOST' ? undefined : code)
          expect(refusalFor(response, lease, 'other')).toBeUndefined()
          await expect(c.operate(lease, write, signal)).rejects.toThrow('INVALID_REQUEST')
          expect(peer.seen).toEqual(['open', 'operate'])
          expect(peer.script.dispatches).toEqual([])
          await expect(c.close(lease, signal)).resolves.toEqual({ ...stop, epoch: lease.epoch })
        } finally {
          await c.dispose()
        }
      },
    )

    it.each(['STALE_TARGET', 'USER_BUSY', 'CONTROL_LOST', 'DENIED'] as const)(
      'keeps the original target pending on %s after dispatch while control can still close',
      async (cause) => {
        const peer = multiplex('', target)
        const conn = await peer.dial(target, signal)
        try {
          const owner = await conn.open(ctx, signal)
          peer.script.inject(write.operationId, { afterDispatch: cause })
          await expect(conn.operate(owner, write, signal)).rejects.toThrow('UNKNOWN_OUTCOME')
          await expect(conn.operate(owner, write, signal)).rejects.toThrow('INVALID_REQUEST')
          expect(peer.script.dispatches).toEqual([write.operationId])
          expect(peer.script.interrupted).toEqual([{ operationId: write.operationId, cause }])
          expect(peer.seen).toEqual(['open', 'operate'])
          await expect(conn.close(owner, signal)).resolves.toEqual({ ...stop, epoch: owner.epoch })
          await expect(conn.operate(owner, op, signal)).rejects.toThrow()
        } finally {
          await conn.dispose()
        }
      },
    )

    it.each(['PARTIAL', 'READBACK_FAILED', 'TIMEOUT'] as const)(
      'preserves the effect boundary after %s and blocks duplicate operation IDs across leases',
      async (code) => {
        const peer = multiplex('', target)
        const conn = await peer.dial(target, signal)
        try {
          const owner = await conn.open(ctx, signal)
          const sibling = await conn.open({ ...ctx, session: 'sibling' }, signal)
          peer.script.inject(write.operationId, code)
          const result = conn.operate(owner, write, signal)
          await expect(result).rejects.toThrow(code === 'TIMEOUT' ? 'UNKNOWN_OUTCOME' : code)
          const response = await result.catch((error) => error)
          expect(refusalFor(response, owner, write.operationId)?.code).toBe(
            code === 'TIMEOUT' ? undefined : code,
          )
          expect(refusalFor(response, sibling, write.operationId)).toBeUndefined()
          await expect(conn.operate(sibling, write, signal)).rejects.toThrow('INVALID_REQUEST')
          expect(peer.script.dispatches).toEqual([write.operationId])
          expect(peer.seen).toEqual(['open', 'open', 'operate'])
          await expect(conn.operate(sibling, op, signal)).resolves.toEqual([])
          await conn.close(owner, signal)
          await conn.close(sibling, signal)
        } finally {
          await conn.dispose()
        }
      },
    )

    it.each(['revoked', 'disconnected'])('never sends a write when already %s', async (fault) => {
      const peer = multiplex('', target)
      const c = await peer.dial(target, signal)
      try {
        const lease = await c.open(ctx, signal)
        if (fault === 'revoked') peer.script.revoke(lease)
        else {
          if (!c.peer) throw Error('missing authenticated peer')
          const closed = once(c.peer.closed, 'abort')
          peer.script.disconnect()
          await closed
        }
        await expect(c.operate(lease, write, signal)).rejects.toThrow('INVALID_REQUEST')
        expect(peer.seen).toEqual(['open'])
        expect(peer.script.dispatches).toEqual([])
      } finally {
        await c.dispose()
      }
    })

    it.each(['malformed-receipt', 'lost-receipt', 'eof', 'revoked-after-send', 'cancel', 'partial-send'])(
      'never repeats an uncertain write (%s)',
      async (fault) => {
        const peer = multiplex(fault, target)
        const c = await peer.dial(target, signal)
        try {
          const lease = await c.open(ctx, signal)
          const sibling = await c.open({ ...ctx, session: 'other' }, signal)
          if (fault === 'lost-receipt' || fault === 'malformed-receipt')
            peer.script.inject(write.operationId, fault)
          const controller = new AbortController()
          const finish = fault === 'lost-receipt' || fault === 'eof' ? undefined : peer.hold('operate')
          if (fault === 'partial-send') {
            const { send } = peer.transport.work
            peer.transport.work.send = (bytes) => {
              send(bytes)
              throw Error('BACKPRESSURE')
            }
          }
          const pending = c.operate(lease, write, controller.signal)
          if (fault === 'revoked-after-send') peer.script.revoke(lease)
          if (fault === 'cancel') controller.abort()
          else if (fault !== 'partial-send') finish?.()
          await expect(pending).rejects.toThrow('UNKNOWN_OUTCOME')
          if (fault === 'cancel') {
            await expect(c.interrupt({ leaseId: lease.id, epoch: 1 }, 'cancel', signal)).resolves.toEqual(
              stop,
            )
            expect(peer.seen.filter((method) => method === 'cancel')).toHaveLength(1)
            finish?.()
          }
          await expect(c.operate(lease, write, signal)).rejects.toThrow()
          await expect(c.operate(sibling, write, signal)).rejects.toThrow('INVALID_REQUEST')
          expect(peer.seen.filter((method) => method === 'operate')).toHaveLength(1)
          expect(peer.script.dispatches).toEqual(fault === 'eof' ? [] : [write.operationId])
          if (fault === 'cancel' || fault === 'revoked-after-send' || fault === 'malformed-receipt')
            await expect(c.operate(sibling, op, signal)).resolves.toEqual([])
          else expect(c.peer?.closed.aborted).toBe(true)
        } finally {
          await c.dispose()
        }
      },
    )

    it.each(['clear', 'failed', 'unclean', 'in-flight'] as const)(
      'keeps a cancelled write fenced through a late work reply and %s cleanup',
      async (fault) => {
        const peer = nativePeer(
          target,
          ({ payload }, reply) => {
            const read = (payload as typeof op).request === op.request
            reply({ result: read ? [] : { dispatched: true } })
          },
          fault,
        )
        const conn = await peer.dial(target, signal)
        try {
          const owner = await conn.open(ctx, signal)
          const sibling = await conn.open({ ...ctx, session: 'other' }, signal)
          if (fault === 'failed') peer.script.failCleanup(owner)
          const late = peer.hold('operate')
          const drain = peer.hold('cancel')
          const controller = new AbortController()
          const result = conn.operate(owner, write, controller.signal)
          controller.abort()
          await expect(result).rejects.toThrow('UNKNOWN_OUTCOME')
          late()
          await expect(conn.operate(sibling, op, signal)).resolves.toEqual([])
          const next = { ...write, operationId: 'next' }
          await expect(conn.operate(sibling, next, signal)).rejects.toThrow('RESOURCE_BUSY')
          expect(peer.script.dispatches).toEqual([write.operationId, op.operationId])
          drain()
          await expect(conn.interrupt({ leaseId: owner.id, epoch: 1 }, 'cancel', signal)).resolves.toEqual({
            epoch: 1,
            cleanup: fault === 'unclean' ? 'unknown' : fault === 'failed' ? 'failed' : 'clear',
            inFlight: fault === 'in-flight' ? ['pending'] : [],
          })
          expect(conn.peer?.inputIsolation?.aborted).toBe(fault !== 'clear')
          await expect(conn.operate(sibling, write, signal)).rejects.toThrow('INVALID_REQUEST')
          if (fault === 'clear') {
            await expect(conn.operate(sibling, next, signal)).resolves.toEqual({ dispatched: true })
          } else {
            await expect(conn.operate(sibling, next, signal)).rejects.toThrow('CLEANUP_FAILED')
            await expect(conn.close(sibling, signal)).resolves.toEqual({ ...stop, epoch: sibling.epoch })
            expect(conn.peer?.inputIsolation?.aborted).toBe(true)
            expect(peer.script.dispatches).toEqual([write.operationId, op.operationId])
          }
        } finally {
          await conn.dispose()
        }
      },
    )

    it.each(['stale', 'unclean', 'failed', 'in-flight', 'timeout'])(
      'isolates input on %s cleanup while allowing independent cleanup',
      async (fault) => {
        vi.useFakeTimers()
        const peer = multiplex(fault, target)
        const c = await peer.dial(target, signal)
        try {
          const a = await c.open({ ...ctx, cancelEpoch: fault === 'stale' ? 2 : 0 }, signal)
          const b = await c.open({ ...ctx, session: 'other' }, signal)
          if (fault === 'timeout') peer.hold('close')
          if (fault === 'failed') peer.script.failCleanup(a)
          const cleanup = c.close(a, signal)
          if (fault === 'timeout') {
            const failure = expect(cleanup).rejects.toThrow('CLEANUP_FAILED')
            await vi.advanceTimersByTimeAsync(5001)
            await failure
          } else if (fault === 'stale') await expect(cleanup).rejects.toThrow('CLEANUP_FAILED')
          else if (fault === 'in-flight')
            await expect(cleanup).resolves.toMatchObject({ inFlight: ['pending'] })
          else
            await expect(cleanup).resolves.toMatchObject({
              cleanup: fault === 'failed' ? 'failed' : 'unknown',
            })
          expect(c.peer?.inputIsolation?.aborted).toBe(true)
          await expect(c.operate(b, write, signal)).rejects.toThrow('CLEANUP_FAILED')
          expect(peer.seen).not.toContain('operate')
          expect(peer.script.dispatches).toEqual([])
          await expect(c.operate(b, op, signal)).resolves.toEqual([])
          await expect(c.close(b, signal)).resolves.toEqual({ ...stop, epoch: b.epoch })
        } finally {
          await c.dispose()
          vi.useRealTimers()
        }
      },
    )
  })

  it('binds leases, rejects old requests and validates method results', async () => {
    for (const fault of ['', 'bad', 'revoked']) {
      const f = fixture(fault)
      const c = await f.dial(spec, signal)
      try {
        const lease = await c.open(ctx, signal)
        await expect(c.operate({ ...lease, connection: 'elsewhere' }, op, signal)).rejects.toThrow()
        await expect(
          c.operate(lease, { ...op, request: JSON.stringify({ action: 'list_windows' }) }, signal),
        ).rejects.toThrow()
        expect(f.seen).toEqual(['open'])
        if (fault === 'revoked') f.script.revoke(lease)
        if (fault) await expect(c.operate(lease, op, signal)).rejects.toThrow()
        else await expect(c.operate(lease, op, signal)).resolves.toEqual([])
        await c.close(lease, signal)
        await expect(c.operate(lease, op, signal)).rejects.toThrow()
      } finally {
        await c.dispose()
      }
    }
  })
  it('uses independent cancellation while work is stalled and treats partial EOF as failure', async () => {
    for (const fault of ['hang', 'eof', 'gap', 'sequence']) {
      const f = fixture(fault)
      const snapshot = vi.fn()
      f.transport.requestSnapshot = snapshot
      const c = await f.dial(spec, signal)
      const lease = await c.open(ctx, signal)
      const read = expect(c.operate(lease, op, signal)).rejects.toThrow()
      if (fault === 'hang')
        expect(await c.interrupt({ leaseId: lease.id, epoch: 1 }, 'cancel', signal)).toEqual(stop)
      await read
      expect(c.peer?.closed.aborted).toBe(fault !== 'hang')
      if (fault === 'gap') expect(snapshot).toHaveBeenCalled()
      await c.dispose()
    }
  })
})
