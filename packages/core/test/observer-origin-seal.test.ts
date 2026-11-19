import { createHmac, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createOriginSeals, hmacSha256Hex } from '../src/observer/origin-seal.js'

// Core cannot import node:crypto, so the origin seal computes HMAC-SHA256 over the selected `#sha256`.
// Node's own HMAC is the reference: any drift in the hand-written construction fails here.
describe('origin seal HMAC', () => {
  it('matches node:crypto HMAC-SHA256 for 64-byte keys over varied messages', () => {
    const messages = ['', 'a', 'agnes/observer-origin-prefix/1\n{}', '会话 🙂', 'x'.repeat(1000)]
    for (let round = 0; round < 64; round++) {
      const key = new Uint8Array(randomBytes(64))
      const message = messages[round % messages.length] + randomBytes(round).toString('hex')
      expect(hmacSha256Hex(key, message)).toBe(createHmac('sha256', key).update(message).digest('hex'))
    }
  })

  it('refuses keys that are not one 64-byte block', () => {
    expect(() => hmacSha256Hex(new Uint8Array(32), 'm')).toThrow('observerOriginSealInvalid')
    expect(() => hmacSha256Hex(new Uint8Array(65), 'm')).toThrow('observerOriginSealInvalid')
  })

  it('accepts its own seal and refuses a tampered field, a tampered mac or another producer', () => {
    const seals = createOriginSeals()
    const binding = {
      sessionId: 's',
      lane: 'main',
      streamId: 'stream',
      continuityId: '00000000-0000-4000-8000-000000000000',
      bindingDigest: 'b'.repeat(64),
    }
    const seal = seals.prepare({
      ...binding,
      coveredSeq: 7,
      integrityDigest: 'c'.repeat(64),
      policyRevision: 0,
    })
    expect(seals.verify(seal, binding)).toEqual(seal)
    expect(seals.verify({ ...seal, coveredSeq: 8 }, binding)).toBeUndefined()
    const flipped = (seal.mac[0] === '0' ? '1' : '0') + seal.mac.slice(1)
    expect(seals.verify({ ...seal, mac: flipped }, binding)).toBeUndefined()
    expect(seals.verify(seal, { ...binding, lane: 'other' })).toBeUndefined()
    expect(createOriginSeals().verify(seal, binding)).toBeUndefined()
  })
})
