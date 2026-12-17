import type { PackageInstalledDescriptor, PackageSource } from '@agnes/protocol'
import { isBundledPlugin } from '@agnes/web-ui'
import type { CommunityRepository } from './community-market.js'

export type CommunityInstallState =
  | { kind: 'not-installed' }
  | { kind: 'managed-elsewhere'; installed: PackageInstalledDescriptor }
  | { kind: 'up-to-date'; installed: PackageInstalledDescriptor; latestVersion: string }
  | {
      kind: 'update-available'
      installed: PackageInstalledDescriptor
      latestVersion: string
      incompatible: boolean
    }
  | { kind: 'installed-newer'; installed: PackageInstalledDescriptor; latestVersion: string }

export type CommunityInspectAvailability = Readonly<{ compatibilityKnown: boolean }>

const LOCAL_SOURCE_TYPES: ReadonlySet<string> = new Set(['file', 'local', 'workspace', 'path'])

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/

const DIGITS_RE = /^\d+$/

interface ParsedSemver {
  readonly major: bigint
  readonly minor: bigint
  readonly patch: bigint
  readonly prerelease: readonly string[]
}

function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(version)
  if (!match) return null
  const [, major, minor, patch, pre] = match
  if (!major || !minor || !patch) return null
  return {
    major: BigInt(major),
    minor: BigInt(minor),
    patch: BigInt(patch),
    prerelease: pre ? pre.split('.') : [],
  }
}

function compareOrder<T extends bigint | number | string>(a: T, b: T): -1 | 0 | 1 {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

export function communityRepositoryUrl(row: Pick<CommunityRepository, 'fullName'>): string {
  return `https://github.com/${row.fullName.split('/').map(encodeURIComponent).join('/')}`
}

export function pinnedCommit(source: PackageSource, repository: string): string | undefined {
  const prefix = `git:${repository}.git#`
  if (source.type !== 'git' || !source.ref.startsWith(prefix)) return undefined
  const commit = source.ref.slice(prefix.length)
  return /^[a-f0-9]{40}$/.test(commit) ? commit : undefined
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (!left || !right) return null

  const majorCmp = compareOrder(left.major, right.major)
  if (majorCmp !== 0) return majorCmp
  const minorCmp = compareOrder(left.minor, right.minor)
  if (minorCmp !== 0) return minorCmp
  const patchCmp = compareOrder(left.patch, right.patch)
  if (patchCmp !== 0) return patchCmp

  const leftPre = left.prerelease
  const rightPre = right.prerelease
  if (leftPre.length === 0 && rightPre.length === 0) return 0
  if (leftPre.length === 0) return 1
  if (rightPre.length === 0) return -1

  const shared = Math.min(leftPre.length, rightPre.length)
  for (let i = 0; i < shared; i++) {
    const leftId = leftPre[i]
    const rightId = rightPre[i]
    if (leftId === undefined || rightId === undefined || leftId === rightId) continue
    const leftNum = DIGITS_RE.test(leftId)
    const rightNum = DIGITS_RE.test(rightId)
    if (leftNum && rightNum) return compareOrder(BigInt(leftId), BigInt(rightId))
    if (leftNum) return -1
    if (rightNum) return 1
    return compareOrder(leftId, rightId)
  }

  return compareOrder(leftPre.length, rightPre.length)
}

export function isCommunityManagedInstall(installed: PackageInstalledDescriptor): boolean {
  return !isBundledPlugin(installed) && !LOCAL_SOURCE_TYPES.has(installed.source.type)
}

export function resolveCommunityInstallState(
  row: CommunityRepository,
  installed: PackageInstalledDescriptor | undefined,
  options?: CommunityInspectAvailability,
): CommunityInstallState {
  if (!installed) return { kind: 'not-installed' }
  if (!isCommunityManagedInstall(installed)) return { kind: 'managed-elsewhere', installed }

  const latest = row.versions?.[0]
  if (!latest || !pinnedCommit(latest.source, communityRepositoryUrl(row))) {
    return { kind: 'up-to-date', installed, latestVersion: latest?.version ?? installed.version }
  }

  const cmp = compareSemver(latest.version, installed.version)
  if (cmp === 1) {
    const incompatible =
      options?.compatibilityKnown !== false &&
      'compatibility' in latest &&
      latest.compatibility?.kind === 'incompatible'
    return {
      kind: 'update-available',
      installed,
      latestVersion: latest.version,
      incompatible,
    }
  }
  if (cmp === -1) {
    return { kind: 'installed-newer', installed, latestVersion: latest.version }
  }
  return { kind: 'up-to-date', installed, latestVersion: latest.version }
}
