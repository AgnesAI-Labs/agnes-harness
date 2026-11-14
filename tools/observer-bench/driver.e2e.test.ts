import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('all refuses incomplete capabilities and smoke labels functional evidence without a performance pass', () => {
  const root = mkdtempSync(join(tmpdir(), 'observer-driver-'))
  try {
    const run = (mode: string[], output: string) =>
      spawnSync(
        process.execPath,
        ['--import', 'tsx', 'tools/bench-observer.ts', ...mode, '--output', output],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: { AGH_HOME: join(root, 'controller-home') },
          timeout: 30_000,
          maxBuffer: 64 * 1024,
        },
      )
    const all = run(['--scenario', 'all'], join(root, 'all'))
    expect(all.status, all.stderr).toBe(2)
    const report = JSON.parse(readFileSync(join(root, 'all/report.json'), 'utf8'))
    expect(report).toMatchObject({
      performanceAcceptance: 'unverified',
      protocol: { warmupTurns: 50, measuredTurns: 500, pairs: 5, seed: 20261112 },
    })
    expect(
      report.metrics.every(
        (m: { status: string; value: number | null }) => m.status === 'unverified' && m.value === null,
      ),
    ).toBe(true)
    expect(report.gaps.join(' ')).toMatch(/owner.*grant|grant.*owner/)
    const smoke = run(['--smoke'], join(root, 'smoke'))
    expect(smoke.status, readFileSync(join(root, 'smoke/report.json'), 'utf8')).toBe(0)
    const diagnostic = JSON.parse(readFileSync(join(root, 'smoke/report.json'), 'utf8'))
    expect(diagnostic).toMatchObject({
      mode: 'functional-smoke',
      functionalGate: 'pass',
      performanceAcceptance: 'unverified',
    })
    expect(diagnostic.probeCoverage).toMatchObject({
      status: 'measured',
      finalGenerations: 1,
      lostRecords: 0,
    })
    expect(
      diagnostic.metrics.some((m: { status: string; value: number | null }) => m.status === 'pass'),
    ).toBe(false)
    expect(diagnostic.artifacts.some((a: { kind: string }) => a.kind === 'process-probe')).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
