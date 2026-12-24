import { PassThrough } from 'node:stream'
import type { LaunchSpec, Method, WireFrame } from '@agnes/cua-contract'
import { assertWireFrame, packet, parseJson } from '@agnes/cua-contract/wire'
import { expect, vi } from 'vitest'
import { binding, codec, proof } from '../src/native-client/codec.js'
import { createNativeDial, type TrustedTransport } from '../src/native-client.js'

const key = Buffer.alloc(32, 42)
export const stop = { epoch: 1, cleanup: 'clear', inFlight: [] }
type Request = Extract<WireFrame, { kind: 'request' }>

// Only the peer is simulated. The Host uses the authenticated native client on both lanes.
export function nativePeer(
  spec: LaunchSpec,
  respond: (request: Request, reply: (data: unknown) => void) => void,
  fault: string | { code: 'UNSUPPORTED' | 'AMBIGUOUS' | 'UNKNOWN_OUTCOME'; detail?: string } = '',
) {
  const work = new PassThrough(),
    control = new PassThrough()
  const closed = vi.fn(() => {
    work.end()
    control.end()
  })
  let transcript: Buffer
  let rx: ReturnType<typeof codec>, priority: ReturnType<typeof codec>
  const epochs = new Map<string, number>()
  const seen: string[] = []
  const requests: Request[] = []
  const held = new Map<Method, (send: () => void) => void>()
  function hold(method: Method) {
    let release: (() => void) | undefined
    held.set(method, (send) => {
      release = send
    })
    return () => {
      if (!release) throw Error('no pending reply')
      release()
    }
  }
  // Seal in delivery order, echo the authenticated request's own correlation fields.
  function deliver(method: Method, send: () => void) {
    const delay = held.get(method)
    held.delete(method)
    if (delay) delay(send)
    else send()
  }
  const transport: TrustedTransport = {
    role: 'execution',
    verifiedPeer: spec,
    contractSha256: 'b'.repeat(64),
    pairingKey: Buffer.from(key),
    grantCurrent: () => fault !== 'revoked',
    close: closed,
    work: {
      incoming: work,
      send(bytes) {
        const raw = bytes.subarray(4)
        if (!rx) {
          const { header, payload } = parseJson(raw) as Request
          const challenge = 'c'.repeat(64)
          const reply = (data: unknown) =>
            work.write(
              packet(
                Buffer.from(
                  JSON.stringify({
                    kind: 'response',
                    seq: header.seq,
                    requestId: header.requestId,
                    ok: true,
                    payload: data,
                  }),
                ),
              ),
            )
          if (header.seq === 1) {
            transcript = binding(raw, challenge, spec)
            reply({
              challenge,
              proof: proof(fault === 'auth' ? Buffer.alloc(32) : key, 'helper', transcript),
            })
          } else {
            expect(payload).toEqual({ proof: proof(key, 'host', transcript) })
            rx = codec(key, transcript, 'work', 'helper')
            priority = codec(key, transcript, 'control', 'helper')
            reply({ proof: proof(key, 'ready', transcript) })
          }
          return
        }
        const request = rx.open(raw) as Request
        const { header } = request
        assertWireFrame(request, header.method)
        seen.push(header.method)
        requests.push(request)
        const response = {
          kind: 'response' as const,
          requestId: header.requestId,
          seq: fault === 'sequence' && header.method === 'operate' ? header.seq + 1 : header.seq,
        }
        const send = (frame: WireFrame) => deliver(header.method, () => work.write(rx.seal(frame)))
        const reply = (payload: unknown) => send({ ...response, ok: true, payload } as WireFrame)
        if (header.method === 'open') {
          const id = epochs.size ? `lease-${epochs.size + 1}` : 'lease'
          const epoch = (request.payload as { cancelEpoch: number }).cancelEpoch
          epochs.set(id, epoch)
          reply({ id, connection: header.connection, epoch, ttlMs: 15000 })
        } else if (header.method === 'operate' && typeof fault === 'object')
          send({ ...response, ok: false, phase: 'operate', retryableRead: false, ...fault })
        else if (header.method === 'operate' && fault === 'eof') work.end(Buffer.from([0, 0]))
        else if (header.method === 'operate' && fault === 'gap') {
          work.write(
            rx.seal({
              kind: 'event',
              topic: 'activity',
              epoch: 1,
              streamSeq: 2,
              payload: { leaseId: 'lease', active: true },
            }),
          )
        } else respond(request, reply)
      },
    },
    control: {
      incoming: control,
      send(bytes) {
        const request = priority.open(bytes.subarray(4)) as Request
        const { header } = request
        assertWireFrame(request, header.method)
        seen.push(header.method)
        requests.push(request)
        const id = { requestId: header.requestId, seq: header.seq }
        const interrupt = header.method === 'cancel' || header.method === 'revoke'
        if (interrupt && header.leaseId)
          epochs.set(header.leaseId, (request.payload as { epoch: number }).epoch)
        const epoch = epochs.get(header.leaseId ?? '') ?? 0
        const result = {
          ...stop,
          epoch: fault === 'stale' && header.leaseId === 'lease' ? epoch - 1 : epoch,
          ...(fault === 'unclean' && header.leaseId === 'lease' && { cleanup: 'unknown' }),
          ...(fault === 'in-flight' && header.leaseId === 'lease' && { inFlight: ['pending'] }),
        }
        deliver(header.method, () =>
          control.write(
            priority.seal(
              interrupt
                ? ({ ...id, kind: 'cancelAck', result } as WireFrame)
                : { ...id, kind: 'response', ok: true, payload: header.method === 'close' ? result : {} },
            ),
          ),
        )
      },
    },
  }
  return { dial: createNativeDial(async () => transport), closed, seen, requests, hold, transport }
}
