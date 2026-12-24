import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import type { LaunchSpec, WireFrame } from '@agnes/cua-contract'
import { nativeProtocol } from '@agnes/cua-contract/manifest'
import { assertWireFrame, packet, parseJson, requireWire } from '@agnes/cua-contract/wire'

export interface Lane {
  incoming: AsyncIterable<Uint8Array>
  // Enqueue immediately, or throw on backpressure. Never queue control behind work.
  send(record: Uint8Array): void
}
export type Channel = 'work' | 'control'

export function proof(key: Uint8Array, stage: string, transcript: Uint8Array) {
  return createHmac('sha256', key).update(`agh-cua-v2/${stage}/`).update(transcript).digest('hex')
}

export function binding(first: Uint8Array, challenge: string, spec: LaunchSpec) {
  return createHash('sha256')
    .update(first)
    .update(challenge)
    .update(JSON.stringify([spec.platform, spec.arch, spec.device, spec.desktop]))
    .digest()
}

export async function handshake(
  spec: LaunchSpec,
  lane: Lane,
  stream: AsyncIterator<Buffer>,
  key: Uint8Array,
  contractSha256: string,
  signal: AbortSignal,
) {
  const connection = randomBytes(32).toString('hex')
  const hello = (seq: number, payload: unknown) => {
    const msg = {
      kind: 'request',
      header: {
        v: nativeProtocol,
        method: 'hello',
        connection,
        requestId: randomBytes(16).toString('hex'),
        seq,
        timeoutMs: 5000,
      },
      payload,
    }
    assertWireFrame(msg, 'hello')
    return msg
  }
  const start = hello(1, {
    min: nativeProtocol,
    max: nativeProtocol,
    role: 'execution',
    helperBuild: spec.helperBuild,
    manifestDigest: spec.manifestDigest,
    contractSha256,
    challenge: randomBytes(32).toString('hex'),
  })
  const first = Buffer.from(JSON.stringify(start))
  async function receive(request: typeof start) {
    const item = await stream.next()
    signal.throwIfAborted()
    requireWire(!item.done)
    const x = parseJson(item.value)
    assertWireFrame(x, 'hello')
    requireWire(
      x.kind === 'response' &&
        x.ok &&
        x.requestId === request.header.requestId &&
        x.seq === request.header.seq,
    )
    return x.payload as { proof: string; challenge?: string }
  }
  lane.send(packet(first))
  const answer = await receive(start)
  requireWire(answer.challenge)
  const transcript = binding(first, answer.challenge, spec)
  function verify(stage: string, value: string) {
    requireWire(timingSafeEqual(Buffer.from(value), Buffer.from(proof(key, stage, transcript))))
  }
  verify('helper', answer.proof)
  const finish = hello(2, { proof: proof(key, 'host', transcript) })
  lane.send(packet(Buffer.from(JSON.stringify(finish))))
  const ready = await receive(finish)
  requireWire(!ready.challenge)
  verify('ready', ready.proof)
  return { connection, transcript }
}

function binary(s: unknown) {
  requireWire(typeof s === 'string' && s.length > 0)
  const b = Buffer.from(s, 'base64')
  requireWire(b.toString('base64') === s)
  return b
}

// Entire WireFrame, header included, is authenticated ciphertext. The only exposed
// fields are a per-lane counter and the canonical base64 ciphertext and GCM tag.
export function codec(key: Uint8Array, transcript: Uint8Array, channel: Channel, side: 'host' | 'helper') {
  const derive = (sender: string) =>
    Buffer.from(hkdfSync('sha256', key, transcript, `agh-cua-v2/${channel}/${sender}`, 32))
  const tx = derive(side)
  const rx = derive(side === 'host' ? 'helper' : 'host')
  let sent = 0,
    received = 0
  let closed = false
  function nonce(seq: number) {
    requireWire(!closed && Number.isSafeInteger(seq))
    const iv = Buffer.alloc(12)
    iv.writeBigUInt64BE(BigInt(seq), 4)
    return iv
  }
  function destroy() {
    closed = true
    tx.fill(0)
    rx.fill(0)
  }
  return {
    destroy,
    seal(frame: WireFrame) {
      const seq = sent + 1
      const iv = nonce(seq)
      const cipher = createCipheriv('aes-256-gcm', tx, iv)
      cipher.setAAD(Buffer.concat([transcript, iv]))
      const body = Buffer.concat([cipher.update(JSON.stringify(frame)), cipher.final()]).toString('base64')
      const result = packet(
        Buffer.from(JSON.stringify({ seq, body, tag: cipher.getAuthTag().toString('base64') })),
      )
      sent = seq
      return result
    },
    open(bytes: Uint8Array): unknown {
      try {
        const msg = parseJson(bytes)
        requireWire(
          msg &&
            typeof msg === 'object' &&
            !Array.isArray(msg) &&
            Object.keys(msg).length === 3 &&
            msg.seq === received + 1,
        )
        const iv = nonce(msg.seq)
        const decipher = createDecipheriv('aes-256-gcm', rx, iv, { authTagLength: 16 })
        decipher.setAAD(Buffer.concat([transcript, iv]))
        decipher.setAuthTag(binary(msg.tag))
        const plain = Buffer.concat([decipher.update(binary(msg.body)), decipher.final()])
        received++
        try {
          return parseJson(plain)
        } finally {
          plain.fill(0)
        }
      } catch {
        destroy()
        throw new Error('CONTROL_LOST')
      }
    },
  }
}
