import { describe, expect, it } from 'vitest'
import { compareSemver, isNewerVersion, isStrictSemver, parseSemver } from '../src/updater/semver.mjs'

describe('desktop updater strict SemVer', () => {
  it('parses strict 3-part SemVer versions', () => {
    expect(parseSemver('0.1.1')).toEqual({ major: 0, minor: 1, patch: 1, raw: '0.1.1' })
    expect(parseSemver('12.34.56')).toEqual({ major: 12, minor: 34, patch: 56, raw: '12.34.56' })
    expect(isStrictSemver('0.0.0')).toBe(true)
  })

  it.each([
    '',
    'v0.1.1',
    '0.1',
    '0.1.1.0',
    '0.1.1-beta.1',
    '0.1.1+build.1',
    '01.1.1',
    '0.01.1',
    '0.1.01',
    'invalid',
    null,
    undefined,
    123,
  ])('rejects invalid version %j', (value) => {
    expect(parseSemver(value)).toBeNull()
    expect(isStrictSemver(value)).toBe(false)
  })

  it('orders versions strictly and never treats equal or older versions as newer', () => {
    expect(compareSemver('0.1.1', '0.1.1')).toBe(0)
    expect(compareSemver('0.1.2', '0.1.1')).toBe(1)
    expect(compareSemver('0.1.1', '0.1.2')).toBe(-1)
    expect(compareSemver('0.10.0', '0.2.9')).toBe(1)
    expect(compareSemver('1.0.0', '0.99.99')).toBe(1)

    expect(isNewerVersion('0.1.2', '0.1.1')).toBe(true)
    expect(isNewerVersion('0.1.1', '0.1.1')).toBe(false)
    expect(isNewerVersion('0.1.0', '0.1.1')).toBe(false)
    expect(() => compareSemver('0.1.1-alpha.1', '0.1.1')).toThrow(TypeError)
  })
})
