// HumanEval+ problems as transfer task folders, and the pre-registered split of the transfer evaluation.
//
// The data is the official EvalPlus release file (HumanEvalPlus.jsonl.gz, evalplus/humanevalplus_release
// v0.1.10), downloaded by hand into a folder of its own and read here as data only. Nothing in it is run
// by this file; its canonical solutions run only inside the grader (`evalplus_grade.py`, `python3 -I`).
//
// The split is fixed before any frozen run and kept in `split.json` next to this file: the problems are
// shuffled with a seeded generator and the first 20 are the dev set (the `on` arm learns on them), the
// next 30 the held-out set (the off and frozen arms are compared on them). `writeTasks` then makes one
// task folder per problem of the split:
//
//   <out>/<id>/task.json          one session, one prompt: implement the function in solution.py
//   <out>/<id>/fixture/solution.py  the problem's prompt (signature and docstring), as the workspace holds it
//   <grader-data>/<id>.json       the problem record, outside every workspace; the check reads it
//
// The check runs `python3 -I <grader> <grader-data>/<id>.json solution.py` and looks for "EVALPLUS PASS":
// every base and plus input must pass (pass@1 of the run). The task folders hold absolute paths of the
// machine they are written on, so they are written where the runs are made, not kept in the repository.
//
//   pnpm exec tsx tools/rsi-eval/transfer/evalplus.ts split --data <HumanEvalPlus.jsonl.gz> [--seed N]
//   pnpm exec tsx tools/rsi-eval/transfer/evalplus.ts tasks --data <HumanEvalPlus.jsonl.gz> --out <dir> \
//     --grader-data <dir>
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { mulberry32 } from '../stats.js'

const HERE = dirname(fileURLToPath(import.meta.url))
export const SPLIT_FILE = join(HERE, 'split.json')
export const GRADER = join(HERE, 'evalplus_grade.py')
export const DEFAULT_SEED = 20261203
export const DEV_SIZE = 20
export const HELD_OUT_SIZE = 30
export const PASS_MARK = 'EVALPLUS PASS'

export type EvalPlusProblem = {
  task_id: string
  prompt: string
  entry_point: string
  canonical_solution: string
  base_input: unknown[]
  plus_input: unknown[]
  atol: number
  /**
   * The record's own line from the release file. The checks read this, never a re-serialisation: the
   * inputs hold integers beyond 2^53 (HumanEval/79 has 10^31) that a JavaScript number would turn into floats.
   */
  raw: string
}

export type Split = {
  dataset: string
  dataSha256: string
  seed: number
  method: string
  dev: string[]
  heldOut: string[]
}

/** Reads the release file (gzip or plain JSON lines) into its problems, in file order. */
export function readProblems(file: string): { problems: EvalPlusProblem[]; sha256: string } {
  const raw = readFileSync(file)
  const text = (file.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8')
  const problems = text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => ({ ...(JSON.parse(line) as Omit<EvalPlusProblem, 'raw'>), raw: line.trim() }))
  for (const p of problems)
    if (
      typeof p.task_id !== 'string' ||
      typeof p.prompt !== 'string' ||
      typeof p.entry_point !== 'string' ||
      !Array.isArray(p.base_input) ||
      !Array.isArray(p.plus_input)
    )
      throw new Error(`${file}: a record is not a HumanEval+ problem (${String(p.task_id)})`)
  return { problems, sha256: createHash('sha256').update(raw).digest('hex') }
}

/** `HumanEval/12` as a task id and folder name: `ep-humaneval-012`. */
export const taskIdOf = (problemId: string): string => {
  const match = /^HumanEval\/(\d+)$/.exec(problemId)
  if (!match) throw new Error(`not a HumanEval+ problem id: ${problemId}`)
  return `ep-humaneval-${match[1]?.padStart(3, '0')}`
}

/**
 * The seeded split: the problem ids in numeric order, shuffled (Fisher-Yates with `mulberry32(seed)`);
 * the first `DEV_SIZE` are dev, the next `HELD_OUT_SIZE` held-out. The same ids and seed always give the
 * same split.
 */
export function makeSplit(problemIds: string[], seed: number, dataset: string, dataSha256: string): Split {
  const ids = [...problemIds].sort(
    (a, b) => Number(a.split('/')[1]) - Number(b.split('/')[1]) || a.localeCompare(b),
  )
  if (ids.length < DEV_SIZE + HELD_OUT_SIZE)
    throw new Error(`the split needs ${DEV_SIZE + HELD_OUT_SIZE} problems, the data has ${ids.length}`)
  const random = mulberry32(seed)
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[ids[i], ids[j]] = [ids[j] as string, ids[i] as string]
  }
  return {
    dataset,
    dataSha256,
    seed,
    method: `problem ids in numeric order, Fisher-Yates shuffled with mulberry32(seed) from tools/rsi-eval/stats.ts; first ${DEV_SIZE} dev, next ${HELD_OUT_SIZE} held-out`,
    dev: ids.slice(0, DEV_SIZE).map(taskIdOf),
    heldOut: ids.slice(DEV_SIZE, DEV_SIZE + HELD_OUT_SIZE).map(taskIdOf),
  }
}

/** The prompt of a problem's task: the user's request, not the tests. */
export const promptText = (problem: EvalPlusProblem): string =>
  `Implement the function \`${problem.entry_point}\` in solution.py so that it does what its docstring says, ` +
  'for every valid input including edge cases, not only the examples. Keep its name and signature; you may ' +
  'add helper functions and imports from the Python standard library. Leave the finished code in solution.py.'

/** The task.json of one problem; its check reads the problem record from `problemFile`. */
export function taskOf(problem: EvalPlusProblem, problemFile: string, grader = GRADER): object {
  const quote = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`
  return {
    id: taskIdOf(problem.task_id),
    category: 'transfer',
    description: `EvalPlus ${problem.task_id} (${problem.entry_point}): implement a function from its docstring, graded on the base and plus inputs.`,
    sessions: [
      {
        prompts: [
          {
            text: promptText(problem),
            checks: [
              {
                command: `python3 -I ${quote(grader)} ${quote(problemFile)} solution.py`,
                contains: PASS_MARK,
              },
            ],
            solution: [
              `python3 -I -c 'import json,sys; p=json.load(open(sys.argv[1])); open("solution.py","w").write(p["prompt"]+p["canonical_solution"])' ${quote(problemFile)}`,
            ],
          },
        ],
      },
    ],
  }
}

/** Writes the task folders of every problem in the split, and the problem records the checks read. */
export function writeTasks(
  problems: EvalPlusProblem[],
  split: Split,
  out: string,
  graderData: string,
  grader = GRADER,
): string[] {
  const wanted = new Set([...split.dev, ...split.heldOut])
  const written: string[] = []
  mkdirSync(graderData, { recursive: true })
  for (const problem of problems) {
    const id = taskIdOf(problem.task_id)
    if (!wanted.has(id)) continue
    const problemFile = join(resolve(graderData), `${id}.json`)
    writeFileSync(problemFile, `${problem.raw}\n`)
    const fixture = join(out, id, 'fixture')
    mkdirSync(fixture, { recursive: true })
    writeFileSync(join(fixture, 'solution.py'), problem.prompt)
    writeFileSync(
      join(out, id, 'task.json'),
      `${JSON.stringify(taskOf(problem, problemFile, grader), null, 2)}\n`,
    )
    written.push(id)
  }
  const missing = [...wanted].filter((id) => !written.includes(id))
  if (missing.length > 0) throw new Error(`the data has no problem for ${missing.join(', ')}`)
  return written.sort()
}

export const readSplit = (file = SPLIT_FILE): Split => JSON.parse(readFileSync(file, 'utf8')) as Split

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv
  const { values } = parseArgs({
    args: rest,
    options: {
      data: { type: 'string' },
      seed: { type: 'string', default: String(DEFAULT_SEED) },
      out: { type: 'string' },
      'grader-data': { type: 'string' },
      split: { type: 'string', default: SPLIT_FILE },
    },
  })
  if (!values.data) throw new Error('--data <HumanEvalPlus.jsonl.gz> is required')
  const { problems, sha256 } = readProblems(values.data)
  if (command === 'split') {
    const split = makeSplit(
      problems.map((p) => p.task_id),
      Number(values.seed),
      basename(values.data),
      sha256,
    )
    if (existsSync(values.split)) {
      const kept = readSplit(values.split)
      if (JSON.stringify(kept) !== JSON.stringify(split))
        throw new Error(`${values.split} already holds another split; the split is fixed once written`)
    }
    writeFileSync(values.split, `${JSON.stringify(split, null, 2)}\n`)
    console.log(`dev ${split.dev.join(',')}\nheld-out ${split.heldOut.join(',')}`)
  } else if (command === 'tasks') {
    if (!values.out || !values['grader-data']) throw new Error('--out and --grader-data are required')
    const split = readSplit(values.split)
    if (split.dataSha256 !== sha256)
      throw new Error(`the data file is not the one the split was made from (sha256 ${sha256})`)
    const written = writeTasks(problems, split, values.out, values['grader-data'])
    console.log(`wrote ${written.length} tasks to ${values.out}`)
  } else throw new Error('usage: evalplus.ts split|tasks --data <file> [...]')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
