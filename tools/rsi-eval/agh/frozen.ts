// The frozen arm's source: what a finished `on` run saved, read from its output folder. That is its saved
// memory paragraphs (the managed paragraphs refinement wrote into each workspace's `MEMORY.md`), its saved
// user memory sections, and the skills installed in its workspaces. Nothing else: not the notes the agent
// wrote into memory by itself, which an `off` run writes as well, and not the work it left in the files.
//
// The paragraphs are seeded as text: a managed paragraph is shown to the agent only while the host's
// registry vouches for it, and the frozen run's registry has no record of another run's saves. Written as
// hand-written memory, the same text is what the agent reads.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AGH_DIR } from '../../../packages/protocol/src/constants.js'
import { runId } from '../prime/run-prime.js'
import { taskFixtures, workspaceName } from '../suite.js'
import type { EvalTask, FrozenSeed, RunOutcome } from '../types.js'
import type { AghHost } from './run-agh.js'

const PACKAGES = join(import.meta.dirname, '..', '..', '..', 'packages')
const MEMORY_INDEX = 'MEMORY.md'

/** The parts of the file memory provider this file uses: its layout and its own paragraph parser. */
export type FrozenMemoryModule = {
  fileMemoryRoots(home: string, workspace: string): { root: string; userRoot: string }
  parseParagraphs(text: string): { paragraphs: readonly { id: string; text: string }[] }
}

export const loadFrozenMemoryModule = async (): Promise<FrozenMemoryModule> => {
  const [index, paragraphs] = await Promise.all([
    import(pathToFileURL(join(PACKAGES, 'memory-file', 'src', 'index.ts')).href),
    import(pathToFileURL(join(PACKAGES, 'memory-file', 'src', 'paragraphs.ts')).href),
  ])
  return {
    ...(index as Pick<FrozenMemoryModule, 'fileMemoryRoots'>),
    ...(paragraphs as Pick<FrozenMemoryModule, 'parseParagraphs'>),
  }
}

export type FrozenSource = {
  runId: string
  /** Per fixture: the saved paragraphs' text, and the folders of the saved skills. */
  workspaces: Map<string, { paragraphs: string[]; skillDirs: string[] }>
  userSections: string[]
}

const savedParagraphs = (file: string, memory: FrozenMemoryModule): string[] =>
  existsSync(file)
    ? memory
        .parseParagraphs(readFileSync(file, 'utf8'))
        .paragraphs.map((p) => p.text.trim())
        .filter((text) => text !== '')
    : []

/**
 * Reads what the `on` run of `task` and `rep` in `fromDir` saved. Refuses a source that is missing, is not
 * an `on` run, was ended by the infrastructure (it is to be redone), or cannot be matched to the task's
 * workspaces.
 */
export function readFrozenSource(
  fromDir: string,
  task: EvalTask,
  rep: number,
  memory: FrozenMemoryModule,
): FrozenSource {
  const id = runId(task.id, 'on', rep)
  const dir = join(fromDir, id)
  const file = join(dir, 'outcome.json')
  if (!existsSync(file))
    throw new Error(
      `the frozen arm needs the on run ${id} in ${fromDir}, and it is not there (no outcome.json)`,
    )
  const outcome = JSON.parse(readFileSync(file, 'utf8')) as RunOutcome
  if (outcome.runId !== id || !/\.on\.r\d+$/.test(outcome.runId))
    throw new Error(`the frozen arm's source ${dir} is not an on run (${outcome.runId})`)
  if (outcome.infraFailed)
    throw new Error(
      `the frozen arm's source ${id} was ended by the upstream (${outcome.infraFailed.reason}); redo it first`,
    )
  // A blocked run stopped part-way: what it saved is a partial lesson, not what the on arm learns.
  if (outcome.blocked)
    throw new Error(
      `the frozen arm's source ${id} was blocked by the host's verifier (${outcome.blocked.reasons.join(', ')}, session ${outcome.blocked.session + 1}); it saved only part of a run`,
    )
  const home = join(dir, 'home')
  const fixtures = taskFixtures(task)
  const memoryDirs = existsSync(join(home, 'memory', 'workspaces'))
    ? readdirSync(join(home, 'memory', 'workspaces'))
    : []
  const workspaces = new Map<string, { paragraphs: string[]; skillDirs: string[] }>()
  for (const fixture of fixtures) {
    const path = outcome.workspaces?.[fixture]
    let root: string | undefined
    if (path !== undefined) root = memory.fileMemoryRoots(home, path).root
    else if (fixtures.length === 1 && memoryDirs.length <= 1)
      // Recorded before the runner kept the workspace paths: one workspace, at most one memory folder.
      root = memoryDirs[0] === undefined ? undefined : join(home, 'memory', 'workspaces', memoryDirs[0])
    else
      throw new Error(
        `the frozen arm's source ${id} does not record which memory folder is the workspace of ${fixture}; it predates recorded workspace paths`,
      )
    const skillsDir = join(dir, workspaceName(fixture), AGH_DIR, 'skills')
    const skillDirs = existsSync(skillsDir)
      ? readdirSync(skillsDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && existsSync(join(skillsDir, entry.name, 'SKILL.md')))
          .map((entry) => join(skillsDir, entry.name))
          .sort()
      : []
    workspaces.set(fixture, {
      paragraphs: root === undefined ? [] : savedParagraphs(join(root, MEMORY_INDEX), memory),
      skillDirs,
    })
  }
  const userRoot = memory.fileMemoryRoots(home, outcome.workspaces?.[fixtures[0] ?? ''] ?? dir).userRoot
  return { runId: id, workspaces, userSections: savedParagraphs(join(userRoot, MEMORY_INDEX), memory) }
}

/** Copies the source's skills into the frozen run's workspaces, before its host starts. */
export function copyFrozenSkills(
  source: FrozenSource,
  workOf: (fixture: string) => string,
): Record<string, string[]> {
  const copied: Record<string, string[]> = {}
  for (const [fixture, { skillDirs }] of source.workspaces) {
    const target = join(workOf(fixture), AGH_DIR, 'skills')
    copied[fixture] = []
    for (const skill of skillDirs) {
      const name = basename(skill)
      mkdirSync(target, { recursive: true })
      cpSync(skill, join(target, name), { recursive: true })
      copied[fixture]?.push(name)
    }
  }
  return copied
}

/** What the frozen run records of its seed. */
export const frozenSeed = (source: FrozenSource, skills: Record<string, string[]>): FrozenSeed => ({
  runId: source.runId,
  paragraphs: Object.fromEntries(
    [...source.workspaces].map(([fixture, w]) => [fixture, w.paragraphs.length]),
  ),
  skills,
  userSections: source.userSections.length,
})

// ------------------------------------------------------------------ the pooled source (cross-task transfer)
//
// `--frozen-pool <folder>`: every frozen run starts with what ALL the `on` runs in that folder saved, merged
// into one bundle, whatever task they ran: the transfer evaluation learns on the dev tasks and applies the
// lessons to other (held-out) tasks. Paragraphs and user sections are deduplicated on their text with the
// white space collapsed; skills by name (the first in run order is kept, a different skill of the same name
// is counted as a conflict). The bundle is the same for every frozen run.

export type FrozenPool = {
  /** The on runs merged, in order. */
  runIds: string[]
  /** On runs that could not be a source (blocked, ended by the upstream, ...), with why. */
  skipped: { runId: string; reason: string }[]
  paragraphs: string[]
  userSections: string[]
  /** Skill folders, one per name. */
  skillDirs: string[]
  duplicates: { paragraphs: number; userSections: number; skills: number }
  /** Skills of the same name whose SKILL.md differed; the first was kept. */
  skillConflicts: string[]
  /** UTF-8 bytes of the paragraphs as seeded (joined by blank lines), and of the user sections. */
  bytes: { paragraphs: number; userSections: number }
}

const normal = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** The `<task>.on.r<n>` run ids in `dir` whose task is one of `tasks`, by task then repetition. */
export function poolRunIds(dir: string, tasks: readonly EvalTask[]): { task: EvalTask; rep: number }[] {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const found: { task: EvalTask; rep: number }[] = []
  for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
    const match = /^(.+)\.on\.r(\d+)$/.exec(name)
    const task = match ? byId.get(match[1] as string) : undefined
    if (match && task && existsSync(join(dir, name, 'outcome.json')))
      found.push({ task, rep: Number(match[2]) })
  }
  return found.sort((a, b) => a.task.id.localeCompare(b.task.id) || a.rep - b.rep)
}

/** Merges what every `on` run in `dir` (of one of `tasks`) saved; refuses a folder with no usable on run. */
export function readFrozenPool(
  dir: string,
  tasks: readonly EvalTask[],
  memory: FrozenMemoryModule,
): FrozenPool {
  const pool: FrozenPool = {
    runIds: [],
    skipped: [],
    paragraphs: [],
    userSections: [],
    skillDirs: [],
    duplicates: { paragraphs: 0, userSections: 0, skills: 0 },
    skillConflicts: [],
    bytes: { paragraphs: 0, userSections: 0 },
  }
  const seenParagraphs = new Set<string>()
  const seenSections = new Set<string>()
  const skills = new Map<string, string>()
  for (const { task, rep } of poolRunIds(dir, tasks)) {
    let source: FrozenSource
    try {
      source = readFrozenSource(dir, task, rep, memory)
    } catch (error) {
      pool.skipped.push({
        runId: runId(task.id, 'on', rep),
        reason: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    pool.runIds.push(source.runId)
    for (const { paragraphs, skillDirs } of source.workspaces.values()) {
      for (const text of paragraphs) {
        if (seenParagraphs.has(normal(text))) pool.duplicates.paragraphs++
        else {
          seenParagraphs.add(normal(text))
          pool.paragraphs.push(text)
        }
      }
      for (const skill of skillDirs) {
        const name = basename(skill)
        const kept = skills.get(name)
        if (kept === undefined) {
          skills.set(name, skill)
          pool.skillDirs.push(skill)
        } else {
          pool.duplicates.skills++
          if (readFileSync(join(kept, 'SKILL.md'), 'utf8') !== readFileSync(join(skill, 'SKILL.md'), 'utf8'))
            pool.skillConflicts.push(`${name} (${source.runId})`)
        }
      }
    }
    for (const text of source.userSections) {
      if (seenSections.has(normal(text))) pool.duplicates.userSections++
      else {
        seenSections.add(normal(text))
        pool.userSections.push(text)
      }
    }
  }
  if (pool.runIds.length === 0)
    throw new Error(
      `the frozen pool ${dir} holds no usable on run of the given tasks${pool.skipped.length ? `: ${pool.skipped.map((s) => s.reason).join('; ')}` : ''}`,
    )
  pool.bytes = {
    paragraphs: Buffer.byteLength(pool.paragraphs.join('\n\n')),
    userSections: Buffer.byteLength(pool.userSections.join('\n\n')),
  }
  return pool
}

/** The pool as the source of one frozen run of `task`: every fixture gets the whole bundle. */
export const poolSource = (pool: FrozenPool, task: EvalTask): FrozenSource => ({
  runId: POOL_RUN_ID,
  workspaces: new Map(
    taskFixtures(task).map((fixture) => [
      fixture,
      { paragraphs: pool.paragraphs, skillDirs: pool.skillDirs },
    ]),
  ),
  userSections: pool.userSections,
})

/** What a pooled frozen run records as the run its lessons came from. */
export const POOL_RUN_ID = 'pool'

/**
 * How a frozen run's lessons reach the model. `note`: as paragraphs of the workspace's `MEMORY.md`, which
 * every turn's memory note shows (within its byte limit). `recall`: each lesson as a memory topic file
 * (`lesson-NN.md`), which the note does not show but `memory_recall` finds, with one index line per lesson
 * (its title and file) in `MEMORY.md`, the way the memory guide keeps an index and topics.
 */
export type FrozenDelivery = 'note' | 'recall'

/** The topic files and the index paragraph of the `recall` delivery. */
export function recallLayout(paragraphs: readonly string[]): {
  topics: { name: string; content: string }[]
  index: string
} {
  const width = String(paragraphs.length).length < 2 ? 2 : String(paragraphs.length).length
  const topics = paragraphs.map((text, i) => ({
    name: `lesson-${String(i + 1).padStart(width, '0')}.md`,
    content: `${text.trim()}\n`,
  }))
  const title = (text: string): string => {
    const first = text.split('\n').find((line) => line.trim() !== '') ?? ''
    const clean = first.replace(/^#+\s*/, '').trim()
    return clean.length > 100 ? `${clean.slice(0, 97)}...` : clean
  }
  const index = [
    'Lessons from earlier tasks (topic files of this memory; recall a lesson when it may apply):',
    ...topics.map((topic, i) => `- ${title(paragraphs[i] as string)} (${topic.name})`),
  ].join('\n')
  return { topics, index }
}

/**
 * Writes as many of `paragraphs` (in order) to the workspace's `MEMORY.md` as the memory index takes: the
 * provider refuses an index past its byte or line limit (`MEMORY_CONSOLIDATION_REQUIRED`), as it would a
 * person's edit, so the last paragraphs are left out until the rest fits. Returns how many were written.
 */
export async function seedFitting(
  host: AghHost,
  workspace: string,
  paragraphs: readonly string[],
): Promise<number> {
  for (let n = paragraphs.length; n > 0; n--) {
    try {
      await host.seedMemory?.(workspace, paragraphs.slice(0, n).join('\n\n'))
      return n
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      const message = error instanceof Error ? error.message : String(error)
      if (code !== 'MEMORY_CONSOLIDATION_REQUIRED' && !message.includes('MEMORY_CONSOLIDATION_REQUIRED'))
        throw error
    }
  }
  return 0
}

/**
 * Seeds a frozen run's memory before its first session: the paragraphs (as note paragraphs, or as topics
 * with an index for `recall`) and the user sections. Returns the seed record with what was written, what
 * the memory index refused (`dropped`) and the note a session would be shown (`note`).
 */
export async function seedFrozenRun(
  host: AghHost,
  frozen: FrozenSource,
  works: ReadonlyMap<string, string>,
  delivery: FrozenDelivery,
  seed: FrozenSeed | undefined,
): Promise<FrozenSeed | undefined> {
  const seeded: Record<string, number> = {}
  const dropped: Record<string, number> = {}
  for (const [fixture, { paragraphs }] of frozen.workspaces) {
    const work = works.get(fixture) as string
    let wanted = paragraphs.length
    if (paragraphs.length === 0) seeded[fixture] = 0
    else if (delivery === 'recall') {
      if (!host.seedTopics)
        throw new Error('this host cannot write memory topics, which recall delivery needs')
      const layout = recallLayout(paragraphs)
      await host.seedTopics(work, layout.topics)
      wanted = 1
      seeded[fixture] = await seedFitting(host, work, [layout.index])
    } else seeded[fixture] = await seedFitting(host, work, paragraphs)
    if (wanted > (seeded[fixture] ?? 0)) dropped[fixture] = wanted - (seeded[fixture] ?? 0)
  }
  if (frozen.userSections.length > 0) {
    if (!host.seedUserMemory)
      throw new Error('this host cannot seed user memory, which this frozen run needs')
    await host.seedUserMemory(frozen.userSections.join('\n\n'))
  }
  if (!seed) return seed
  // What the model will be shown of the seed: the memory note has byte limits of its own.
  const note: NonNullable<FrozenSeed['note']> = {}
  if (host.memoryNote) for (const [fixture, work] of works) note[fixture] = await host.memoryNote(work)
  return {
    ...seed,
    ...(delivery === 'recall' ? { delivery } : { paragraphs: seeded }),
    ...(Object.keys(dropped).length > 0 ? { dropped } : {}),
    ...(host.memoryNote ? { note } : {}),
  }
}

/** Reads the pool once and writes what it holds to `frozen-pool.json` in `out`, before anything is paid for. */
export function loadFrozenPool(
  dir: string,
  tasks: readonly EvalTask[],
  out: string,
  memory: FrozenMemoryModule,
): FrozenPool {
  const pool = readFrozenPool(dir, tasks, memory)
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'frozen-pool.json'), `${JSON.stringify({ from: dir, ...pool }, null, 2)}\n`)
  console.error(
    `frozen pool: ${pool.runIds.length} on runs, ${pool.paragraphs.length} paragraphs (${pool.bytes.paragraphs} bytes), ${pool.userSections.length} user sections, ${pool.skillDirs.length} skills; ${pool.skipped.length} runs skipped`,
  )
  return pool
}
