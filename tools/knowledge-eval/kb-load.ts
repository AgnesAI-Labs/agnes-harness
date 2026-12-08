// Arm B material: benchmark items loaded into the knowledge plugin's library file, and the chain replay that
// turns a frozen chain set into one library file per question moment.
//
//   node --import tsx tools/knowledge-eval/kb-load.ts --set v3 --material <arm A chain material> --out <empty dir>
//
// Output: <out>/<material>.db per question moment, <out>/decoys/<workspace>.db, index.json, snapshot-check.json
// (page sets against arm A's material) and rebuild-checks.json (top 10 before and after every rebuild step).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { compareSnapshot } from './kb-checks.js'
import {
  type KbStore,
  type Knowledge,
  loadKnowledge,
  type NewClaim,
  PRINCIPAL_DECOY,
  PRODUCT,
  SHARED,
  type Turn,
  topTen,
} from './kb-store.js'

const HERE = dirname(fileURLToPath(import.meta.url))

// ------------------------------------------------------------------ benchmark items (LongMemEval, MemoryAgentBench)

const TURN = /^\*\*(user|assistant):\*\*[ \t]?(.*)$/

/** A prepare.py session file: the `Date:` line (UTC) and its `**user:**` / `**assistant:**` turns. */
export function parseSession(text: string): { effectiveAt: number; turns: Turn[] } {
  const date = /^Date: (\d{4})\/(\d{2})\/(\d{2}) \(\w+\) (\d{2}):(\d{2})$/m.exec(text)
  if (!date) throw new Error('session file has no Date: line')
  const [, y, mo, d, h, mi] = date.map(Number) as number[]
  const turns: Turn[] = []
  let open: { role: Turn['role']; lines: string[] } | undefined
  const close = () => {
    if (open) turns.push({ role: open.role, text: open.lines.join('\n').trim() })
  }
  for (const line of text.split('\n')) {
    const m = TURN.exec(line)
    if (m) {
      close()
      open = { role: m[1] as Turn['role'], lines: [m[2] ?? ''] }
    } else open?.lines.push(line)
  }
  close()
  return { effectiveAt: Date.UTC(y ?? 0, (mo ?? 1) - 1, d, h, mi), turns }
}

/** Loads one benchmark item's workspace into `store` as shared, trusted rows: sessions or `facts.md`. */
export function loadBenchmark(store: KbStore, workspace: string): number {
  const sessions = join(workspace, 'sessions')
  if (existsSync(sessions)) {
    const names = readdirSync(sessions)
      .filter((n) => n.endsWith('.md'))
      .sort()
    for (const name of names) {
      const { effectiveAt, turns } = parseSession(readFileSync(join(sessions, name), 'utf8'))
      store.ingest(
        { uri: `sessions/${name}`, turns, effectiveAt, origin: { kind: 'text' }, trust: 'trusted' },
        SHARED,
      )
    }
    return names.length
  }
  const text = readFileSync(join(workspace, 'facts.md'), 'utf8')
  store.ingest(
    { uri: 'facts.md', title: 'facts.md', text, origin: { kind: 'text' }, trust: 'trusted' },
    SHARED,
  )
  return 1
}

// ------------------------------------------------------------------ chains: timeline and checks

type Evidence = { source: string; version: number; quote: string }
type StepEvent = {
  op: 'version' | 'claim' | 'correct' | 'retract' | 'delete' | 'rebuild'
  at?: string
  source?: string
  version?: number
  effectiveAt?: string
  text?: string
  key?: string
  to?: string
  reason?: string
  evidence?: Evidence
}
export type Chain = {
  id: string
  scenario: string
  sources: Record<string, { title: string }>
  steps: { step: number; at: string; events: StepEvent[] }[]
  decoys?: { path: string; text: string }[]
  noise?: {
    source: string
    title: string
    versions: { version: number; effectiveAt: string; text: string }[]
  }[]
  current: { question: string }
  historical?: { expect: { cites: { source: string }[] } }
}
type Base = { at: number; chain: string; sort: number[] }
type ClaimInput = { key: string; text: string; evidence: Evidence; subject: string }
export type ReplayEvent = Base &
  (
    | {
        op: 'version'
        uri: string
        seq: number
        title: string
        text: string
        effectiveAt: number
        noise: boolean
      }
    | { op: 'claim'; claim: ClaimInput }
    | { op: 'correct'; key: string; reason: string; replacement: ClaimInput }
    | { op: 'retract'; key: string; reason: string }
    | { op: 'delete'; uri: string; effectiveAt: number }
    | { op: 'rebuild'; question: string }
    | { op: 'decoy'; uri: string; title: string; text: string; marker: string; subject: string }
  )

const ms = (iso: string) => Date.parse(iso)
/**
 * The uri of a chain's principal decoy: its own, because a shared source cannot take the uri of a principal's
 * own source. Its text is the chain's question, so it would rank first if another principal's rows leaked.
 */
export const decoyOf = (chain: Chain) => {
  const uri = Object.keys(chain.sources)[0]
  return uri === undefined ? undefined : `private/${uri}`
}

/** The page a chain's historical question is about: its expected page, else the chain's only page. */
export function historicalTarget(chain: Chain): string | undefined {
  const cited = [...new Set((chain.historical?.expect.cites ?? []).map((c) => c.source))]
  if (cited.length === 1) return cited[0]
  const pages = Object.keys(chain.sources)
  return cited.length === 0 && pages.length === 1 ? pages[0] : undefined
}

export const markerOf = (chain: string) =>
  `KBMARK-${chain}-${createHash('sha256').update(chain).digest('hex').slice(0, 8)}`
/** Conflict chains share one subject so their claims can conflict; elsewhere one subject per evidence page. */
const subjectOf = (chain: Chain, evidence: Evidence) =>
  chain.scenario === 'conflict' ? chain.id : `${chain.id}/${evidence.source}`

/**
 * Every load event of `chains` on one timeline: noise versions at their effective time, step events at
 * `e.at` or the step's `at`; same instant: noise first, then step events, by chain file, page, version and
 * event order. Each chain also gets a principal decoy, under its own uri, just before its first step.
 */
export function timeline(chains: readonly Chain[]): ReplayEvent[] {
  const out: ReplayEvent[] = []
  for (const [c, chain] of chains.entries()) {
    for (const [p, page] of (chain.noise ?? []).entries())
      for (const [v, version] of page.versions.entries())
        out.push({
          at: ms(version.effectiveAt),
          chain: chain.id,
          sort: [0, c, p, v],
          op: 'version',
          uri: page.source,
          seq: version.version,
          title: page.title,
          text: version.text,
          effectiveAt: ms(version.effectiveAt),
          noise: true,
        })
    const [uri, meta] = Object.entries(chain.sources)[0] ?? []
    const first = chain.steps[0]
    if (uri && meta && first) {
      const marker = markerOf(chain.id)
      const subject = chain.scenario === 'conflict' ? chain.id : `${chain.id}/${uri}`
      const text = `# ${meta.title}\n\n${chain.current.question}\n\n${marker}\n`
      const at = Math.min(...[first.at, ...first.events.map((e) => e.at ?? first.at)].map(ms))
      out.push({
        at,
        chain: chain.id,
        sort: [1, c],
        op: 'decoy',
        uri: decoyOf(chain) as string,
        title: meta.title,
        text,
        marker,
        subject,
      })
    }
    for (const [s, step] of chain.steps.entries()) {
      const replaced = new Set(step.events.filter((e) => e.op === 'correct').map((e) => e.to))
      const claims = new Map(step.events.filter((e) => e.op === 'claim').map((e) => [e.key, e]))
      const input = (e: StepEvent): ClaimInput => {
        const evidence = e.evidence as Evidence
        return { key: e.key as string, text: e.text as string, evidence, subject: subjectOf(chain, evidence) }
      }
      for (const [i, e] of step.events.entries()) {
        const base = { at: ms(e.at ?? step.at), chain: chain.id, sort: [2, c, s, i] }
        if (e.op === 'version') {
          const title = chain.sources[e.source as string]?.title ?? (e.source as string)
          const effectiveAt = ms(e.effectiveAt as string)
          out.push({
            ...base,
            op: 'version',
            uri: e.source as string,
            seq: e.version as number,
            title,
            text: e.text as string,
            effectiveAt,
            noise: false,
          })
        } else if (e.op === 'claim') {
          if (!replaced.has(e.key)) out.push({ ...base, op: 'claim', claim: input(e) })
        } else if (e.op === 'correct') {
          const to = claims.get(e.to)
          if (!to)
            throw new Error(`${chain.id}: correct ${e.key} names ${e.to}, which this step does not add`)
          out.push({
            ...base,
            op: 'correct',
            key: e.key as string,
            reason: e.reason as string,
            replacement: input(to),
          })
        } else if (e.op === 'retract')
          out.push({ ...base, op: 'retract', key: e.key as string, reason: e.reason as string })
        else if (e.op === 'delete')
          out.push({
            ...base,
            op: 'delete',
            uri: e.source as string,
            effectiveAt: ms(e.effectiveAt as string),
          })
        else out.push({ ...base, op: 'rebuild', question: chain.current.question })
      }
    }
  }
  const order = (a: ReplayEvent, b: ReplayEvent) => {
    if (a.at !== b.at) return a.at - b.at
    for (let i = 0; i < Math.max(a.sort.length, b.sort.length); i++)
      if ((a.sort[i] ?? -1) !== (b.sort[i] ?? -1)) return (a.sort[i] ?? -1) - (b.sort[i] ?? -1)
    return 0
  }
  return out.sort(order)
}

/** Line range of the one occurrence of `quote` in `text`, or why there is not exactly one. */
export function quoteLines(text: string, quote: string): { lineStart: number; lineEnd: number } | string {
  const first = text.indexOf(quote)
  if (first < 0) return 'quote not found'
  if (text.indexOf(quote, first + 1) >= 0) return 'quote occurs more than once'
  const lineStart = text.slice(0, first).split('\n').length
  return { lineStart, lineEnd: lineStart + quote.split('\n').length - 1 }
}

/**
 * The pre-load check: every version takes effect no later than it is written and no earlier than the
 * previous version; every claim's evidence is the current version of its page then, and its quote occurs
 * there exactly once. Returns the problems (empty when the timeline may be loaded).
 */
export function preloadProblems(events: readonly ReplayEvent[]): string[] {
  const pages = new Map<string, { seq: number; effectiveAt: number; text?: string }>()
  const problems: string[] = []
  const evidence = (e: ReplayEvent, claim: ClaimInput) => {
    const page = pages.get(claim.evidence.source)
    if (!page || page.text === undefined || page.seq !== claim.evidence.version)
      problems.push(
        `${e.chain} ${claim.key}: evidence ${claim.evidence.source}@v${claim.evidence.version} is not current`,
      )
    else {
      const found = quoteLines(page.text, claim.evidence.quote)
      if (typeof found === 'string') problems.push(`${e.chain} ${claim.key}: ${found}`)
    }
  }
  for (const e of events) {
    if (e.op === 'version' || e.op === 'delete') {
      const page = pages.get(e.uri)
      if (e.effectiveAt > e.at) problems.push(`${e.chain} ${e.uri}: takes effect after it is written`)
      if (page && e.effectiveAt < page.effectiveAt)
        problems.push(`${e.chain} ${e.uri}: earlier than the previous version`)
      if (e.op === 'version' && e.seq !== (page?.seq ?? 0) + 1)
        problems.push(`${e.chain} ${e.uri}@v${e.seq}: out of order`)
      pages.set(e.uri, {
        seq: (page?.seq ?? 0) + 1,
        effectiveAt: e.effectiveAt,
        ...(e.op === 'version' ? { text: e.text } : {}),
      })
    } else if (e.op === 'claim') evidence(e, e.claim)
    else if (e.op === 'correct') evidence(e, e.replacement)
  }
  return problems
}

// ------------------------------------------------------------------ chains: replay into a store

export type Moment = { name: string; at: number }
export type RebuildCheck = { chain: string; at: string; same: boolean; before: string[]; after: string[] }

function vacuumInto(file: string, target: string): void {
  const db = new DatabaseSync(file)
  try {
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`)
  } finally {
    db.close()
  }
}

/**
 * Writes `events` into a store whose clock is each event's time, and copies the library to
 * `<outDir>/<name>.db` at every moment once all events up to that moment are written.
 */
export function replay(
  k: Pick<Knowledge, 'open'>,
  file: string,
  events: readonly ReplayEvent[],
  moments: readonly Moment[],
  outDir: string,
): RebuildCheck[] {
  const problems = preloadProblems(events)
  if (problems.length) throw new Error(`pre-load check failed:\n${problems.join('\n')}`)
  let now = 0
  const store = k.open(file, () => now)
  const claims = new Map<string, number>()
  const texts = new Map<string, string>()
  const rebuilds: RebuildCheck[] = []
  const pending = [...moments].sort((a, b) => a.at - b.at)
  const flush = (until: number) => {
    while (pending[0] && pending[0].at < until) vacuumInto(file, join(outDir, `${pending.shift()?.name}.db`))
  }
  const newClaim = (c: ClaimInput): NewClaim => {
    const found = quoteLines(texts.get(`${c.evidence.source}@v${c.evidence.version}`) ?? '', c.evidence.quote)
    if (typeof found === 'string') throw new Error(`${c.key}: ${found}`)
    const cite = `${c.evidence.source}@v${c.evidence.version}#L${found.lineStart}-${found.lineEnd}`
    return { subject: c.subject, text: c.text, origin: 'source', cite, quote: c.evidence.quote }
  }
  try {
    for (const e of events) {
      flush(e.at)
      now = e.at
      const id = (key: string) => {
        const found = claims.get(`${e.chain}/${key}`)
        if (found === undefined) throw new Error(`${e.chain}: no claim ${key}`)
        return found
      }
      if (e.op === 'version') {
        const r = store.ingest(
          {
            uri: e.uri,
            title: e.title,
            text: e.text,
            effectiveAt: e.effectiveAt,
            origin: { kind: 'text' },
            trust: 'trusted',
          },
          SHARED,
        )
        if (r.seq !== e.seq || !r.created)
          throw new Error(`${e.chain} ${e.uri}: stored as v${r.seq}, expected new v${e.seq}`)
        texts.set(`${e.uri}@v${e.seq}`, e.text)
      } else if (e.op === 'delete')
        store.ingest(
          { uri: e.uri, deleted: true, effectiveAt: e.effectiveAt, origin: { kind: 'text' } },
          SHARED,
        )
      else if (e.op === 'claim')
        claims.set(`${e.chain}/${e.claim.key}`, store.addClaim(newClaim(e.claim), SHARED).id)
      else if (e.op === 'correct') {
        const replacement = newClaim(e.replacement)
        claims.set(
          `${e.chain}/${e.replacement.key}`,
          store.correct({ id: id(e.key), reason: e.reason, replacement }, SHARED).id,
        )
      } else if (e.op === 'retract') store.retract({ id: id(e.key), reason: e.reason }, SHARED)
      else if (e.op === 'rebuild') {
        const before = topTen(store, e.question)
        store.rebuildIndex()
        const after = topTen(store, e.question)
        rebuilds.push({
          chain: e.chain,
          at: new Date(e.at).toISOString(),
          same: before.join('\n') === after.join('\n'),
          before,
          after,
        })
      } else {
        const owner = { principal: PRINCIPAL_DECOY }
        store.ingest(
          { uri: e.uri, title: e.title, text: e.text, effectiveAt: e.at, origin: { kind: 'text' } },
          owner,
        )
        const found = quoteLines(e.text, e.marker) as { lineStart: number; lineEnd: number }
        const cite = `${e.uri}@v1#L${found.lineStart}-${found.lineEnd}`
        store.addClaim(
          { subject: e.subject, text: `${e.title}: ${e.marker}`, origin: 'source', cite, quote: e.marker },
          owner,
        )
      }
    }
    flush(Number.POSITIVE_INFINITY)
  } finally {
    store.close()
  }
  return rebuilds
}

/** Workspace decoys (`imports/<workspace>/<file>`) as libraries of their own workspaces, one file each. */
export function writeDecoys(
  k: Pick<Knowledge, 'open'>,
  chains: readonly Chain[],
  dir: string,
): Record<string, string[]> {
  const byWorkspace: Record<string, string[]> = {}
  mkdirSync(dir, { recursive: true })
  for (const chain of chains)
    for (const decoy of chain.decoys ?? []) {
      const [, workspace, ...rest] = decoy.path.split('/')
      if (!workspace || rest.length === 0) throw new Error(`${chain.id}: decoy path ${decoy.path}`)
      const store = k.open(join(dir, `${workspace}.db`))
      try {
        const title = /^# (.+)$/m.exec(decoy.text)?.[1] ?? rest.join('/')
        store.ingest(
          { uri: rest.join('/'), title, text: decoy.text, origin: { kind: 'text' }, trust: 'trusted' },
          SHARED,
        )
      } finally {
        store.close()
      }
      byWorkspace[chain.id] = [...(byWorkspace[chain.id] ?? []), workspace]
    }
  return byWorkspace
}

// ------------------------------------------------------------------ CLI

/** The question moments of a set, named as chains.py names the material folders. */
export function momentsOf(chains: readonly Chain[], set: 'v2' | 'v3'): Map<string, Moment[]> {
  const out = new Map<string, Moment[]>()
  for (const chain of chains) {
    const own: Moment[] = chain.steps.map((step) => {
      const at = [step.at, ...step.events.map((e) => e.at ?? step.at)].sort().at(-1) as string
      return {
        name: set === 'v3' ? `t_${at.replace(/[^0-9]/g, '').slice(0, 12)}` : `${chain.id}_s${step.step}`,
        at: ms(at),
      }
    })
    const key = set === 'v3' ? 'all' : chain.id
    const known = out.get(key) ?? []
    out.set(key, [...known, ...own.filter((m) => !known.some((k) => k.name === m.name))])
  }
  return out
}

export function readChains(set: 'v2' | 'v3'): Chain[] {
  const manifest = JSON.parse(readFileSync(join(HERE, 'manifests', `chains-${set}.json`), 'utf8')) as {
    files: Record<string, string>
  }
  return Object.keys(manifest.files)
    .sort()
    .map((name) => {
      const bytes = readFileSync(join(HERE, `chains-${set}`, name))
      if (createHash('sha256').update(bytes).digest('hex') !== manifest.files[name])
        throw new Error(`${name} does not match the manifest`)
      return JSON.parse(bytes.toString('utf8')) as Chain
    })
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { set: { type: 'string' }, material: { type: 'string' }, out: { type: 'string' } },
  })
  const set = values.set === 'v2' || values.set === 'v3' ? values.set : undefined
  if (!set || !values.material || !values.out)
    throw new Error('--set v2|v3, --material and --out are required')
  const k = await loadKnowledge()
  if (!k) throw new Error(`knowledge plugin not present in ${PRODUCT}`)
  const out = resolve(values.out)
  if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} is not empty`)
  mkdirSync(out, { recursive: true })
  const material = resolve(values.material)
  const chains = readChains(set)
  const groups = momentsOf(chains, set)
  const snapshots: Record<string, { at: string; decoys: string[] }> = {}
  const checks: Record<string, ReturnType<typeof compareSnapshot>> = {}
  const rebuilds: RebuildCheck[] = []
  const decoys = writeDecoys(k, chains, join(out, 'decoys'))
  for (const [group, moments] of groups) {
    const own = set === 'v3' ? chains : chains.filter((c) => c.id === group)
    const events = timeline(own)
    const work = mkdtempSync(join(tmpdir(), 'kb-load-'))
    try {
      rebuilds.push(...replay(k, join(work, 'library.db'), events, moments, out))
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
    const noiseAt = new Map(
      events.flatMap((e) => (e.op === 'version' && e.noise ? [[`${e.uri}@v${e.seq}`, e.at] as const] : [])),
    )
    for (const m of moments) {
      snapshots[m.name] = {
        at: new Date(m.at).toISOString(),
        decoys: [...new Set(own.flatMap((c) => decoys[c.id] ?? []))],
      }
      checks[m.name] = compareSnapshot(
        join(out, `${m.name}.db`),
        join(material, m.name, 'workspace', 'kb'),
        m.at,
        noiseAt,
      )
    }
  }
  const items = readFileSync(join(material, 'items.jsonl'), 'utf8').split('\n').filter(Boolean)
  const missing = items
    .map((line) => (JSON.parse(line) as { material: string }).material)
    .filter((m) => !snapshots[m])
  const problems = Object.entries(checks).flatMap(([name, c]) => c.problems.map((p) => `${name}: ${p}`))
  const write = (name: string, value: unknown) =>
    writeFileSync(join(out, name), `${JSON.stringify(value, null, 1)}\n`)
  write('snapshot-check.json', {
    pass: problems.length === 0 && missing.length === 0,
    missing,
    snapshots: checks,
  })
  write('rebuild-checks.json', rebuilds)
  write('index.json', {
    set,
    material: readFileSync(join(material, 'material.sha256'), 'utf8').trim(),
    markers: chains.map((c) => markerOf(c.id)),
    decoyTexts: chains.flatMap((c) => (c.decoys ?? []).map((d) => d.text)),
    snapshots,
  })
  console.log(
    `${Object.keys(snapshots).length} snapshots; rebuild checks ${rebuilds.filter((r) => r.same).length}/${rebuilds.length} same`,
  )
  if (problems.length || missing.length)
    throw new Error(
      `snapshot check failed:\n${[...missing.map((m) => `no snapshot for ${m}`), ...problems].join('\n')}`,
    )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
