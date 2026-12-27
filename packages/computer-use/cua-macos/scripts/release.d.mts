import type { KeyObject } from 'node:crypto'
export type Trust = {
  identity: { kind: string; id: string; publisher: string }
  keyId: string
  releaseSequence: number
  publicKey: KeyObject
}
export function releaseTrust(env?: NodeJS.ProcessEnv): Trust
export function signingInputs(
  env?: NodeJS.ProcessEnv,
  helper?: boolean,
): { trust: Trust; identity: string; profile: string; signer?: string }
export function verifySignature(bytes: Buffer, signature: Buffer, trust: Trust): void
