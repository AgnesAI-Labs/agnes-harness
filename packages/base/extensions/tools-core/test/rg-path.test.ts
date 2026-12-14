import { execFileSync } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ripgrepPath as exported } from '../../../src/index.js'
import { ripgrepPath } from '../src/rg-path.js'

describe('ripgrepPath', () => {
  it('resolves the pinned platform binary from a source install and runs it', () => {
    const path = ripgrepPath()
    expect(isAbsolute(path)).toBe(true)
    expect(execFileSync(path, ['--version'], { encoding: 'utf8' })).toContain('ripgrep ')
  })

  it('is exported from the package entry', () => {
    expect(exported).toBe(ripgrepPath)
  })
})
