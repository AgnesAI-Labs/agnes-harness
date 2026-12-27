const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u

export function parseSemver(value) {
  if (typeof value !== 'string') return null
  const match = STRICT_SEMVER.exec(value)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  return { major, minor, patch, raw: value }
}

export function isStrictSemver(value) {
  return parseSemver(value) !== null
}

export function compareSemver(left, right) {
  const a = parseSemver(left)
  const b = parseSemver(right)
  if (!a || !b) {
    throw new TypeError(
      `Expected strict 3-part SemVer versions, got "${String(left)}" and "${String(right)}"`,
    )
  }
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  return 0
}

export function isNewerVersion(candidate, current) {
  return compareSemver(candidate, current) > 0
}
