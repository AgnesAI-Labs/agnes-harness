import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const TOOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const REPO_ROOT = resolve(TOOL_ROOT, '..', '..')

export const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

export function percentile(values: readonly number[], q: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0, 3)
}

export const round = (value: number, digits = 4) => Number(value.toFixed(digits))

/** A fresh directory under the OS temp dir; removed by the returned callback. */
export function freshDir(label: string): { dir: string; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `agh-retrieval-eval-${label}-`))
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) }
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function git(...args: string[]): string {
  try {
    return execFileSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

export function environment(arm: string) {
  const dirtyProduct = git('status', '--porcelain', '--', 'packages').split('\n').filter(Boolean)
  return {
    arm,
    commit: git('rev-parse', 'HEAD'),
    lastProductCommit: git('log', '-1', '--format=%H', '--', 'packages'),
    branch: git('rev-parse', '--abbrev-ref', 'HEAD'),
    productTreeClean: dirtyProduct.length === 0,
    dirtyProductFiles: dirtyProduct,
    node: process.version,
    icu: process.versions.icu,
    sqlite: process.versions.sqlite,
    platform: `${process.platform}-${process.arch}`, // guards-allow-platform: recorded in the run's environment report only
    cpu: cpus()[0]?.model ?? 'unknown',
    startedAt: new Date().toISOString(),
  }
}

/** One check's verdict, with the evidence that decided it. */
export type Check = {
  id: string
  tc: string
  title: string
  pass: boolean | null
  expected: string
  observed: string
  evidence?: unknown
  /** Set when the case could not run on this checkout; it is not scored (never counted as 0). */
  untested?: string
}

export function check(
  tc: string,
  id: string,
  title: string,
  expected: string,
  pass: boolean | null,
  observed: string,
  evidence?: unknown,
): Check {
  return { id, tc, title, pass, expected, observed, ...(evidence === undefined ? {} : { evidence }) }
}

export const codeOf = (error: unknown) => String((error as { code?: string }).code ?? error)

export const untested = (tc: string, id: string, title: string, expected: string, reason: string): Check => ({
  id,
  tc,
  title,
  pass: null,
  expected,
  observed: `untested: ${reason}`,
  untested: reason,
})
