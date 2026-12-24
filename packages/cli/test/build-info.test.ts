import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { buildInfo } from '../tools/build-info.mjs'

it('records the supplied repository identity without adopting an enclosing repository for archives', () => {
  const root = resolve('.')
  const expected = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const info = buildInfo(root, '0.1.0', 'dev')
  expect(info).toMatchObject({ schemaVersion: 1, version: '0.1.0', distribution: 'dev', commit: expected })
  expect(info.buildId).toMatch(/^[a-f0-9-]{36}$/)
  expect(Number.isNaN(Date.parse(info.builtAt ?? ''))).toBe(false)
  // A nested directory without an archive stamp must not inherit the parent commit.
  expect(buildInfo(resolve('packages/cli'), '0.1.0', 'dev').commit).toBeNull()
  expect(buildInfo(resolve('packages/not-a-real-build-root'), '0.1.0', 'dev').commit).toBeNull()
})

it('uses a full commit id in exported archives and leaves unresolved stamps unknown', () => {
  const root = mkdtempSync(join(tmpdir(), 'agh-export-'))
  try {
    for (const text of ['$Format:%H$', '123abc', 'a'.repeat(40) + 'x', 'main']) {
      writeFileSync(join(root, '.git_archival.txt'), text)
      expect(buildInfo(root, '0.1.0', 'dev').commit).toBeNull()
    }
    const commit = 'abcdef01'.repeat(5)
    writeFileSync(join(root, '.git_archival.txt'), commit + '\n')
    expect(buildInfo(root, '0.1.0', 'dev').commit).toBe(commit)
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})
