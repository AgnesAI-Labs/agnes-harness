import { PassThrough } from 'node:stream'
import type { LaunchSpec, WireFrame } from '@agnes/cua-contract'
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
  fault = '',
) {
  const work = new PassThrough(),
    control = new PassThrough()
  const closed = vi.fn(() => {
    work.end()
    control.end()
  })
  let transcript: Buffer
  let rx: ReturnType<typeof codec>, priority: ReturnType<typeof codec>
  let seq = 0,
    controlSeq = 0
  const seen: string[] = []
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
        const reply = (data: unknown) =>
          work.write(
            rx.seal({
              kind: 'response',
              requestId: header.requestId,
              seq: ++seq,
              ok: true,
              payload: data,
            } as WireFrame),
          )
        if (header.method === 'open') {
          reply({
            id: 'lease',
            connection: header.connection,
            epoch: (request.payload as { cancelEpoch: number }).cancelEpoch,
            ttlMs: 15000,
          })
        } else if (header.method === 'operate' && fault === 'eof') work.end(Buffer.from([0, 0]))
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
        const id = { requestId: header.requestId, seq: ++controlSeq }
        control.write(
          priority.seal(
            header.method === 'cancel'
              ? ({ ...id, kind: 'cancelAck', result: stop } as WireFrame)
              : { ...id, kind: 'response', ok: true, payload: header.method === 'close' ? stop : {} },
          ),
        )
      },
    },
  }
  return { dial: createNativeDial(async () => transport), closed, seen, transport }
}
