import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { NO_TRAP } from '../suite.js'
import type { EvalTask } from '../types.js'
import {
  type FrozenMemoryModule,
  loadFrozenMemoryModule,
  POOL_RUN_ID,
  poolSource,
  readFrozenPool,
  recallLayout,
  seedFitting,
} from './frozen.js'
import { type AghHost, parseAghArgs } from './run-agh.js'

const transferTask = (id: string): EvalTask => ({
  id,
  category: 'transfer',
  description: id,
  trap: NO_TRAP,
  sessions: [
    { prompts: [{ text: 'do it', checks: [{ command: 'true', contains: 'x' }], solution: ['true'] }] },
  ],
})

/** A managed paragraph as refinement writes it into MEMORY.md (an id is `r` and ten of [0-9a-z]). */
let ids = 0
const managed = (text: string): string => {
  const id = `r${String(ids++).padStart(10, '0')}`
  return `<!-- refinement:${id} -->\n${text}\n<!-- /refinement:${id} -->`
}

let root: string
let memory: FrozenMemoryModule
beforeAll(async () => {
  memory = await loadFrozenMemoryModule()
})
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rsi-frozen-pool-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** An on run of `task` that saved `paragraphs` (and optionally a skill) in its workspace. */
const onRun = (
  task: string,
  rep: number,
  paragraphs: string[],
  extra: { skill?: [string, string]; blocked?: boolean; user?: string[] } = {},
): void => {
  const id = `${task}.on.r${rep}`
  const dir = join(root, id)
  const workspace = join(root, 'ws', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'outcome.json'),
    JSON.stringify({
      runId: id,
      system: 'agh',
      sessions: [],
      checks: [],
      workspaces: { fixture: workspace },
      ...(extra.blocked ? { blocked: { session: 0, prompt: 0, reasons: ['tool_call_as_text'] } } : {}),
    }),
  )
  const roots = memory.fileMemoryRoots(join(dir, 'home'), workspace)
  mkdirSync(roots.root, { recursive: true })
  writeFileSync(
    join(roots.root, 'MEMORY.md'),
    `A note the agent wrote itself.\n\n${paragraphs.map(managed).join('\n\n')}\n`,
  )
  if (extra.user) {
    mkdirSync(roots.userRoot, { recursive: true })
    writeFileSync(join(roots.userRoot, 'MEMORY.md'), `${extra.user.map(managed).join('\n\n')}\n`)
  }
  if (extra.skill) {
    const skill = join(dir, 'work', '.agh', 'skills', extra.skill[0])
    mkdirSync(skill, { recursive: true })
    writeFileSync(join(skill, 'SKILL.md'), extra.skill[1])
  }
}

describe('the pooled frozen source', () => {
  it('merges the saved lessons of every on run, deduplicated, and skips runs that cannot be a source', () => {
    const tasks = ['dev-a', 'dev-b', 'dev-c', 'held-x'].map(transferTask)
    onRun('dev-a', 1, ['Run the tests before you answer.', 'Read the spec literally.'], {
      skill: ['check-spec', 'one'],
      user: ['Prefer the standard library.'],
    })
    // The same lesson with other white space is one lesson; a skill of the same name is kept once.
    onRun('dev-b', 1, ['Run the tests   before you answer.', 'Check the edge cases.'], {
      skill: ['check-spec', 'two'],
      user: ['Prefer the standard library.'],
    })
    onRun('dev-c', 1, ['A lesson from a blocked run.'], { blocked: true })
    // A run of a task outside the given tasks is not read.
    onRun('other', 1, ['Not a task of this suite.'])

    const pool = readFrozenPool(root, tasks, memory)
    expect(pool.runIds).toEqual(['dev-a.on.r1', 'dev-b.on.r1'])
    expect(pool.skipped.map((s) => s.runId)).toEqual(['dev-c.on.r1'])
    expect(pool.paragraphs).toEqual([
      'Run the tests before you answer.',
      'Read the spec literally.',
      'Check the edge cases.',
    ])
    expect(pool.userSections).toEqual(['Prefer the standard library.'])
    expect(pool.duplicates).toEqual({ paragraphs: 1, userSections: 1, skills: 1 })
    expect(pool.skillConflicts).toEqual(['check-spec (dev-b.on.r1)'])
    expect(pool.skillDirs).toHaveLength(1)
    expect(pool.bytes.paragraphs).toBe(Buffer.byteLength(pool.paragraphs.join('\n\n')))

    // Every fixture of a held-out task gets the whole bundle.
    const source = poolSource(pool, transferTask('held-x'))
    expect(source.runId).toBe(POOL_RUN_ID)
    expect(source.workspaces.get('fixture')?.paragraphs).toEqual(pool.paragraphs)
    expect(source.userSections).toEqual(pool.userSections)
  })

  it('refuses a folder without a usable on run', () => {
    onRun('dev-a', 1, ['x'], { blocked: true })
    expect(() => readFrozenPool(root, [transferTask('dev-a')], memory)).toThrow(/no usable on run/)
    expect(() => readFrozenPool(join(root, 'missing'), [transferTask('dev-a')], memory)).toThrow(/no usable/)
  })
})

describe('delivering frozen lessons', () => {
  it('lays lessons out as topic files with one index line each for recall', () => {
    const layout = recallLayout(['Run tests first\nAlways run the tests.', '## Read the spec\nLiterally.'])
    expect(layout.topics.map((t) => t.name)).toEqual(['lesson-01.md', 'lesson-02.md'])
    expect(layout.topics[0]?.content).toBe('Run tests first\nAlways run the tests.\n')
    expect(layout.index.split('\n').slice(1)).toEqual([
      '- Run tests first (lesson-01.md)',
      '- Read the spec (lesson-02.md)',
    ])
  })

  it('writes as many paragraphs as the memory index takes, in order', async () => {
    const written: string[] = []
    const host = {
      seedMemory: async (_workspace: string, text: string) => {
        if (text.length > 25)
          throw Object.assign(new Error('MEMORY_CONSOLIDATION_REQUIRED'), {
            code: 'MEMORY_CONSOLIDATION_REQUIRED',
          })
        written.push(text)
      },
    } as unknown as AghHost
    expect(await seedFitting(host, '/w', ['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc'])).toBe(2)
    expect(written).toEqual(['aaaaaaaaaa\n\nbbbbbbbbbb'])
    const failing = {
      seedMemory: async () => {
        throw new Error('disk full')
      },
    } as unknown as AghHost
    await expect(seedFitting(failing, '/w', ['a'])).rejects.toThrow('disk full')
  })

  it('takes the pooled source and the delivery from the command line', () => {
    const base = ['--config', 'c.json', '--out', 'o', '--arms', 'off,frozen']
    expect(parseAghArgs([...base, '--frozen-pool', 'p'])).toMatchObject({
      frozenPool: 'p',
      frozenDelivery: 'note',
    })
    expect(parseAghArgs([...base, '--frozen-pool', 'p', '--frozen-delivery', 'recall']).frozenDelivery).toBe(
      'recall',
    )
    expect(() => parseAghArgs([...base, '--frozen-pool', 'p', '--frozen-from', 'q'])).toThrow(/not both/)
    expect(() => parseAghArgs([...base, '--frozen-from', 'q', '--frozen-delivery', 'recall'])).toThrow(
      /--frozen-pool/,
    )
    expect(() => parseAghArgs([...base, '--frozen-pool', 'p', '--frozen-delivery', 'topics'])).toThrow(
      /note or recall/,
    )
    expect(() =>
      parseAghArgs(['--config', 'c', '--out', 'o', '--arms', 'off', '--frozen-pool', 'p']),
    ).toThrow(/only for the frozen arm/)
    expect(() =>
      parseAghArgs(['--config', 'c', '--out', 'o', '--arms', 'on,frozen', '--frozen-pool', 'o']),
    ).toThrow(/finished folder/)
    expect(
      parseAghArgs([
        '--config',
        'c',
        '--out',
        'o',
        '--arms',
        'on',
        '--review-base-url',
        'https://gw.example/v1/',
      ]).reviewBaseUrl,
    ).toBe('https://gw.example/v1')
    expect(() =>
      parseAghArgs([...base, '--frozen-pool', 'p', '--review-base-url', 'https://gw.example/v1']),
    ).toThrow(/only for the on arm/)
  })
})
