import { createHash } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'

export type OwnerScope = { home: string; profile: string }

// Registry entries and history epochs must identify the same normalized scope.
export function ownerRef({ home, profile }: OwnerScope) {
  if (!isAbsolute(home) || !profile || /[/\\\0]/.test(profile) || profile === '.' || profile === '..')
    throw new Error('UNVERIFIED_HELPER')
  return createHash('sha256')
    .update(JSON.stringify([normalize(home).replace(/\/$/, ''), profile]))
    .digest('hex')
}
