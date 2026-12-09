import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { freshDir, REPO_ROOT, round } from './common.js'
import { type ArmRun, returnedSize, timed } from './scifact.js'

/**
 * The knowledge plugin's modules, imported from the product checkout at run time (this checkout, or
 * AGH_EVAL_PRODUCT): the plugin package must be present, and file and web sources go through the plugin's
 * own `importSource`. Without them every knowledge case is untested with this reason, never scored 0.
 */
export const PRODUCT = resolve(process.env.AGH_EVAL_PRODUCT ?? REPO_ROOT)
export const ABSENT = 'knowledge plugin not present'
const PROFILE = 'local-dev'
const PACKAGE_ID = '@agnes/knowledge'
const FILES = {
  plugin: 'packages/package-manager/bundled-plugins/knowledge/package.json',
  store: 'packages/knowledge-store/src/index.ts',
  sources: 'packages/knowledge/src/sources.ts',
  runtime: 'packages/knowledge/src/runtime.ts',
  state: 'packages/host-extensions/src/profile/plugin-state.ts',
  lexical: 'packages/lexical-search/src/index.ts',
}

type Writer = { principal: string | null }
export type KbHit = {
  kind: 'passage' | 'claim' | 'deleted'
  uri: string
  seq: number
  rank: number
  text: string
  sourceStatus: string
  lineStart: number
  lineEnd: number
  role: string
}
/** The part of the product's `KnowledgeStore` these cases use. */
export type KbStore = {
  ingest(
    i: { uri: string; title?: string; origin: { kind: 'text' }; trust?: 'trusted' } & (
      | { text: string }
      | { deleted: true }
    ),
    w: Writer,
  ): { seq: number; created: boolean }
  search(q: { query: string; limit?: number; principal: string }): { hits: KbHit[] }
  rebuildIndex(): { docs: number; chunks: number }
  close(): void
}
export type FetchResult = {
  url: string
  statusCode: number
  contentType: string
  body: { kind: 'html' | 'text'; content: string }
  truncation: { bytes: boolean; decoded: boolean }
}
export type FakeFetch = (url: string) => Promise<FetchResult>
type Ports = {
  fs: { read(path: string, options?: { limit?: number }): Promise<Uint8Array> }
  net: { fetchPublic?: FakeFetch }
  workspaceRoot: string
  platform: 'posix' | 'win32'
}
type ImportArgs = { path?: string; url?: string; deleted?: true; uri?: string; title?: string }
type Modules = {
  openKnowledgeStore(file: string, clock?: () => number): KbStore
  splitDocument(text: string): { text: string; lineStart: number; lineEnd: number }[]
  normalizeText(text: string): string
  importSource(
    store: KbStore,
    writer: Writer,
    args: ImportArgs,
    ports: Ports,
  ): Promise<{ seq: number; created: boolean }>
  knowledgeDbPath(stateDir: string, workspaceRoot: string): string
  pluginStateDirectory(stateRoot: string, profile: string, packageId: string): string
  /** The kernel of the same checkout. */
  lexical: {
    rebuildAll(db: DatabaseSync, docs: Iterable<object>): void
    search(db: DatabaseSync, query: string, options: { aggregate: boolean }): { doc: string }[]
  }
}

let modules: Promise<Modules | undefined> | undefined
export function knowledgeModules(root = PRODUCT): Promise<Modules | undefined> {
  modules ??= (async () => {
    const paths = Object.values(FILES).map((file) => join(root, file))
    if (paths.some((path) => !existsFile(path))) return undefined
    const load = (file: string) => import(pathToFileURL(join(root, file)).href)
    const [store, sources, runtime, state, lexical] = await Promise.all(
      [FILES.store, FILES.sources, FILES.runtime, FILES.state, FILES.lexical].map(load),
    )
    return { ...store, ...sources, ...runtime, ...state, lexical } as Modules
  })()
  return modules
}

const existsFile = (path: string) => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** A knowledge base opened where the plugin keeps it: `<dataDir>/plugin-state/<package dir>/<sha256(workspace)>.db`. */
export type EvalKnowledge = {
  store: KbStore
  file: string
  workspace: string
  modules: Modules
  /** Opens the same file again (after the caller changed it on disk). */
  reopen(): KbStore
}

export async function openEvalKnowledge(dir: string): Promise<EvalKnowledge | undefined> {
  const m = await knowledgeModules()
  if (!m) return undefined
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const stateDir = m.pluginStateDirectory(join(dir, 'data', 'plugin-state'), PROFILE, PACKAGE_ID)
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const file = m.knowledgeDbPath(stateDir, realpathSync(workspace))
  const kb: EvalKnowledge = {
    store: m.openKnowledgeStore(file),
    file,
    workspace: realpathSync(workspace),
    modules: m,
    reopen: () => {
      kb.store = m.openKnowledgeStore(file)
      return kb.store
    },
  }
  return kb
}

function ports(kb: EvalKnowledge, fetchPublic?: FakeFetch): Ports {
  return {
    fs: {
      read: async (path, options) => {
        const bytes = readFileSync(resolve(kb.workspace, path))
        return options?.limit === undefined ? bytes : bytes.subarray(0, options.limit)
      },
    },
    net: fetchPublic ? { fetchPublic } : {},
    workspaceRoot: kb.workspace,
    platform: process.platform === 'win32' ? 'win32' : 'posix',
  }
}

/** Imports a workspace file through the plugin's `path` import, as `knowledge_ingest { path }` does. */
export const importFileCase = (kb: EvalKnowledge, path: string, writer: Writer = { principal: 'eval' }) =>
  kb.modules.importSource(kb.store, writer, { path }, ports(kb))

/**
 * Imports a page through the plugin's `url` import, with `ctx.net.fetchPublic` replaced by `fakeFetch`;
 * `title` is the optional title argument of `knowledge_ingest { url, title }`.
 */
export const importWebCase = (
  kb: EvalKnowledge,
  url: string,
  fakeFetch: FakeFetch,
  writer: Writer = { principal: 'eval' },
  title?: string,
) =>
  kb.modules.importSource(
    kb.store,
    writer,
    title === undefined ? { url } : { url, title },
    ports(kb, fakeFetch),
  )

/** Deletes a source the way `knowledge_ingest { uri, deleted: true }` does. */
export const deleteCase = (kb: EvalKnowledge, uri: string, writer: Writer = { principal: 'eval' }) =>
  kb.modules.importSource(kb.store, writer, { uri, deleted: true }, ports(kb))

/** A `fetchPublic` that serves offline HTML pages by URL and answers 404 otherwise. */
export function offlineFetch(pages: Readonly<Record<string, string>>): FakeFetch {
  return async (url) => {
    const content = pages[url]
    return {
      url,
      statusCode: content === undefined ? 404 : 200,
      contentType: 'text/html; charset=utf-8',
      body: { kind: 'html', content: content ?? '' },
      truncation: { bytes: false, decoded: false },
    }
  }
}

// ------------------------------------------------------------------ SciFact through the knowledge base

type Doc = { id: string; title: string; text: string }
type Query = { id: string; text: string }
const TOP = 20
const REVISED = ' This abstract was revised.'
const uriOf = (id: string) => `scifact:${id}`

/** Source uris ordered by their best hit (`KbHit.rank`), not by the model-facing time order. */
export function sourcesByRank(hits: readonly KbHit[]): string[] {
  const best = new Map<string, number>()
  for (const hit of hits) best.set(hit.uri, Math.min(best.get(hit.uri) ?? Number.POSITIVE_INFINITY, hit.rank))
  return [...best.entries()].sort((a, b) => a[1] - b[1]).map(([uri]) => uri)
}

/** SciFact doc ids of the top `top` sources (20 by default). */
export const rankSources = (hits: readonly KbHit[], top = TOP): string[] =>
  sourcesByRank(hits)
    .slice(0, top)
    .map((uri) => uri.slice('scifact:'.length))

/** Every 10th document by number gets a second version: the 10% perturbation. */
export const revisedIds = (corpus: readonly Doc[]) =>
  corpus
    .map((d) => d.id)
    .sort((a, b) => Number(a) - Number(b))
    .filter((_, i) => (i + 1) % 10 === 0)

const unavailable = (): ArmRun => ({ status: 'unavailable', note: ABSENT, reason: ABSENT, rankings: {} })

/**
 * The knowledge arms: KB (every abstract ingested once, `search({ limit: 60 })`, sources by best rank, top
 * 20), KB-chunks (the same passages straight into the kernel of this commit, best chunk per document) and
 * KB-revised (KB after 10% of the abstracts got a second version). Unavailable without the plugin.
 */
export async function knowledgeArms(
  corpus: readonly Doc[],
  queries: readonly Query[],
): Promise<Record<'KB' | 'KB-chunks' | 'KB-revised', ArmRun>>
export async function knowledgeArms(
  corpus: readonly Doc[],
  queries: readonly Query[],
  deep: number,
): Promise<Record<'KB', ArmRun>>
/**
 * With `deep`, only arm KB, ranked to that depth (the store returns at most 60 passages, so fewer sources
 * may come back), without the returned-size and update measurements.
 */
export async function knowledgeArms(
  corpus: readonly Doc[],
  queries: readonly Query[],
  deep?: number,
): Promise<Record<string, ArmRun>> {
  const tmp = freshDir('kb')
  try {
    const kb = await openEvalKnowledge(tmp.dir)
    if (!kb)
      return deep
        ? { KB: unavailable() }
        : { KB: unavailable(), 'KB-chunks': unavailable(), 'KB-revised': unavailable() }
    const { store } = kb
    try {
      const shared = { principal: null }
      const t0 = performance.now()
      for (const d of corpus)
        store.ingest(
          { uri: uriOf(d.id), title: d.title, text: d.text, origin: { kind: 'text' }, trust: 'trusted' },
          shared,
        )
      const buildMs = round(performance.now() - t0, 1)
      const top = deep ?? TOP
      const run = (q: Query) =>
        rankSources(store.search({ query: q.text, limit: 60, principal: 'eval' }).hits, top)
      const note = `knowledge store: one version per abstract, search limit 60, sources by best rank, top ${top}`
      const KB: ArmRun = {
        status: 'ok',
        note,
        buildMs,
        diskBytes: statSync(kb.file).size,
        ...timed(queries, run),
        ...(deep ? { depth: deep } : {}),
      }
      if (deep) return { KB }
      KB.returned = returnedSize(
        10,
        'passage text of knowledge_search hits at its default limit (10)',
        queries.map((q) =>
          store
            .search({ query: q.text, limit: 10, principal: 'eval' })
            .hits.reduce((n, hit) => n + hit.text.length, 0),
        ),
      )

      const revised = new Set(revisedIds(corpus))
      const t1 = performance.now()
      for (const d of corpus)
        if (revised.has(d.id))
          store.ingest(
            {
              uri: uriOf(d.id),
              title: d.title,
              text: `${d.text}${REVISED}`,
              origin: { kind: 'text' },
              trust: 'trusted',
            },
            shared,
          )
      const updateMs = round(performance.now() - t1, 1)
      KB.update = {
        docs: revised.size,
        totalMs: updateMs,
        perDocMs: round(updateMs / revised.size, 2),
        how: 'ingest of a second version per changed abstract (indexed in the same call)',
      }
      const stale = new Map<string, number>()
      const after = timed(queries, (q) => {
        const hits = store.search({ query: q.text, limit: 60, principal: 'eval' }).hits
        stale.set(
          q.id,
          hits.filter((h) => h.kind === 'passage' && h.seq === 1 && revised.has(h.uri.slice(8))).length,
        )
        return rankSources(hits)
      })
      const staleV1 = [...stale.values()].reduce((a, b) => a + b, 0)
      const KBRevised: ArmRun = {
        status: 'ok',
        note: `KB after a second version (text + "${REVISED.trim()}") of every 10th abstract by number`,
        ...after,
        extra: { revisedDocs: revised.size, currentV1Passages: staleV1 },
      }
      return { KB, 'KB-chunks': chunkKernelArm(corpus, queries, kb.modules), 'KB-revised': KBRevised }
    } finally {
      kb.store.close()
    }
  } finally {
    tmp.dispose()
  }
}

/** The kernel of this commit over the knowledge base's own passages, outside the knowledge layer. */
function chunkKernelArm(corpus: readonly Doc[], queries: readonly Query[], m: Modules): ArmRun {
  const tmp = freshDir('kb-chunks')
  const db = new DatabaseSync(join(tmp.dir, 'index.sqlite'))
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL')
    const t0 = performance.now()
    m.lexical.rebuildAll(
      db,
      corpus.map((d) => ({
        doc: d.id,
        title: d.title,
        fingerprint: '',
        chunks: m.splitDocument(m.normalizeText(d.text)),
      })),
    )
    const buildMs = round(performance.now() - t0, 1)
    const run = (q: Query) =>
      m.lexical
        .search(db, q.text, { aggregate: true })
        .slice(0, TOP)
        .map((hit) => hit.doc)
    return {
      status: 'ok',
      note: 'kernel search() over the knowledge passages (600-char split), title column, best chunk per doc, top 20',
      buildMs,
      ...timed(queries, run),
    }
  } finally {
    db.close()
    tmp.dispose()
  }
}
