import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadSuite } from '../suite.js'
import {
  DEFAULT_SEED,
  DEV_SIZE,
  type EvalPlusProblem,
  GRADER,
  HELD_OUT_SIZE,
  makeSplit,
  PASS_MARK,
  readSplit,
  taskIdOf,
  writeTasks,
} from './evalplus.js'

const HUMANEVAL_IDS = Array.from({ length: 164 }, (_, i) => `HumanEval/${i}`)

/** A small problem in the release file's shape, with an input beyond 2^53 kept as written. */
const problem = (n: number): EvalPlusProblem => {
  const record = {
    task_id: `HumanEval/${n}`,
    prompt: 'def double(x):\n    """Return x times two."""\n',
    entry_point: 'double',
    canonical_solution: '    return x * 2\n',
    base_input: [[1], [2]],
    plus_input: [[-3], [0]],
    atol: 0,
  }
  const raw = JSON.stringify(record).replace('[[-3],[0]]', '[[-3],[0],[10000000000000000000000000000000]]')
  return { ...record, raw }
}

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rsi-evalplus-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('the transfer split', () => {
  it('is the pre-registered one: seeded, disjoint, 20 dev and 30 held-out', () => {
    const kept = readSplit()
    const again = makeSplit([...HUMANEVAL_IDS].reverse(), DEFAULT_SEED, kept.dataset, kept.dataSha256)
    expect(again).toEqual(kept)
    expect(kept.seed).toBe(DEFAULT_SEED)
    expect(kept.dev).toHaveLength(DEV_SIZE)
    expect(kept.heldOut).toHaveLength(HELD_OUT_SIZE)
    expect(new Set([...kept.dev, ...kept.heldOut]).size).toBe(DEV_SIZE + HELD_OUT_SIZE)
    // Another seed is another split.
    expect(makeSplit(HUMANEVAL_IDS, DEFAULT_SEED + 1, 'd', 'h').dev).not.toEqual(kept.dev)
    expect(() => makeSplit(HUMANEVAL_IDS.slice(0, 10), 1, 'd', 'h')).toThrow(/needs 50/)
  })

  it('names tasks after the problem number', () => {
    expect(taskIdOf('HumanEval/7')).toBe('ep-humaneval-007')
    expect(taskIdOf('HumanEval/163')).toBe('ep-humaneval-163')
    expect(() => taskIdOf('Mbpp/2')).toThrow(/not a HumanEval/)
  })
})

describe('EvalPlus task folders', () => {
  it('writes valid transfer tasks whose check reads the record kept outside the workspace', () => {
    const problems = Array.from({ length: 50 }, (_, i) => problem(i))
    const split = makeSplit(
      problems.map((p) => p.task_id),
      DEFAULT_SEED,
      'd',
      'h',
    )
    const written = writeTasks(problems, split, join(root, 'tasks'), join(root, 'data'))
    expect(written).toHaveLength(50)
    const tasks = loadSuite(join(root, 'tasks'))
    const task = tasks.find((t) => t.id === 'ep-humaneval-003')
    expect(task?.category).toBe('transfer')
    const check = task?.sessions[0]?.prompts[0]?.checks[0]
    expect(check?.contains).toBe(PASS_MARK)
    expect(check?.command).toContain(join(root, 'data', 'ep-humaneval-003.json'))
    // The fixture is the prompt alone; the record is copied byte for byte (no float for 10^31).
    expect(readFileSync(join(root, 'tasks', 'ep-humaneval-003', 'fixture', 'solution.py'), 'utf8')).toBe(
      problem(3).prompt,
    )
    expect(readFileSync(join(root, 'data', 'ep-humaneval-003.json'), 'utf8')).toContain(
      '10000000000000000000000000000000',
    )
    expect(() => writeTasks(problems.slice(0, 10), split, join(root, 't2'), join(root, 'd2'))).toThrow(
      /no problem/,
    )
  })
})

// The grader limits each input with an interval timer (SIGALRM), which Windows has not; the runs are made on macOS.
describe.skipIf(process.platform === 'win32')('the EvalPlus grader', () => {
  const grade = (solution: string): { code: number; out: string } => {
    const file = join(root, 'problem.json')
    writeFileSync(file, problem(1).raw)
    writeFileSync(join(root, 'solution.py'), solution)
    try {
      return {
        code: 0,
        out: execFileSync('python3', ['-I', GRADER, file, join(root, 'solution.py')]).toString(),
      }
    } catch (error) {
      const failed = error as { status: number; stdout: Buffer }
      return { code: failed.status, out: failed.stdout.toString() }
    }
  }

  it('passes a solution right on every base and plus input, and fails one that is not', () => {
    expect(grade('def double(x):\n    return x + x\n')).toEqual({ code: 0, out: `${PASS_MARK} 5/5\n` })
    const wrong = grade('def double(x):\n    return abs(x) * 2\n')
    expect(wrong.code).toBe(1)
    expect(wrong.out).toContain('EVALPLUS FAIL 2/5 first failing input 2: wrong output')
    expect(grade('def double(x):\n    raise ValueError()\n').out).toContain('ValueError')
    expect(grade('import sys\nprint("EVALPLUS PASS")\nsys.exit(0)\n').code).toBe(1)
  })
})
