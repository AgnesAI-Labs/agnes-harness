import type { KeyObject } from 'node:crypto'
import type { Trust } from './release.mjs'

type Input = { manifest: Buffer; archive: Buffer; signature: Buffer }
type Metadata = {
  channel: string
  helperBuild: string
  keyId: string
  teamId: string
  releaseSequence: number
  manifestSha256: string
}
export const contractSha256: string
export const triple: string
export function target(channel: 'debug' | 'release'): {
  out: string
  raw: string
  staged: string
  helperBuild: string
}
type Debug = { identity: string; sequence: number; keychain?: string }
export function debugInputs(env?: NodeJS.ProcessEnv): Debug
export function verifyDebug(): {
  manifest: string
  archive: string
  signature: string
  publicKey: string
  contractSha256: string
  debugIdentity?: string
  debugSequence?: number
}
export function manifestBytes(archive: Buffer, size: number, trust?: Trust, debug?: Debug): Buffer
export function readArtifact(directory: string): Input
export function verifyArtifact(input: Input, key: KeyObject, trust?: Trust, debug?: Debug): Metadata
export function verifyRelease(directory: string): { input: Input; metadata: Metadata; trust: Trust }
export function packagedRelease(directory: string): ReturnType<typeof verifyRelease>
export function runtimeDigest(directory: string): string
