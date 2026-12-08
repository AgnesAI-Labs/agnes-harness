// The product's knowledge modules as the eval tools use them, and where the knowledge plugin keeps a workspace's
// library. The modules are not on the eval branch: they are imported from the product checkout at run time
// (this checkout, or AGH_EVAL_PRODUCT). Without them `loadKnowledge` returns undefined.
import { chmodSync, existsSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PRODUCT = resolve(process.env.AGH_EVAL_PRODUCT ?? join(HERE, '..', '..'))
export const PROFILE = 'local-dev'
export const PACKAGE_ID = '@agnes/knowledge'
/** The principal of a local standalone session: what the eval reads as. */
export const READER = 'local'
export const PRINCIPAL_DECOY = 'someone-else'
/** Rows the loading scripts write: shared, readable by every principal. */
export const SHARED = { principal: null }
export const otherWorkspace = (name: string) => `/kb-eval/workspaces/${name}`

export type Turn = { role: 'user' | 'assistant'; text: string }
export type ClaimView = {
  id: number
  status: 'current' | 'corrected' | 'retracted'
  citable: boolean
  note?: string
  conflict?: string
  lineStart: number
  lineEnd: number
}
export type KbHit = {
  kind: 'passage' | 'claim' | 'deleted'
  uri: string
  seq: number
  role: string
  effectiveAt: string
  sourceStatus: 'current' | 'superseded' | 'deleted'
  lineStart: number
  lineEnd: number
  text: string
  claims: ClaimView[]
  deleted?: { at: string; lastSeq: number }
}
export type KbRead = {
  uri: string
  seq: number
  effectiveAt: string
  validTo?: string
  lines: { from: number; to: number; text: string }[]
  quoteFound?: boolean
  claims: ClaimView[]
}
type Writer = { principal: string | null }
export type NewClaim = { subject: string; text: string; origin: 'source'; cite: string; quote: string }
type Body = { text: string } | { turns: Turn[] } | { deleted: true }
/** The part of the product's `KnowledgeStore` the eval uses. */
export type KbStore = {
  ingest(
    i: {
      uri: string
      title?: string
      effectiveAt?: number
      origin: { kind: 'text' }
      trust?: 'trusted'
    } & Body,
    w: Writer,
  ): { seq: number; created: boolean }
  addClaim(c: NewClaim, w: Writer): { id: number }
  correct(c: { id: number; reason: string; replacement: NewClaim }, w: Writer): { id: number }
  retract(c: { id: number; reason: string }, w: Writer): void
  search(q: { query: string; limit?: number; asOf?: number; uri?: string; principal: string }): {
    hits: KbHit[]
    noRecordAtTime?: true
  }
  read(q: ({ cite: string } | { uri: string; seq?: number }) & { principal: string; quote?: string }): KbRead
  rebuildIndex(): { docs: number; chunks: number }
  close(): void
}
export type Knowledge = {
  open(file: string, clock?: () => number): KbStore
  parseCite(text: string): { uri: string; seq: number; lineStart?: number; lineEnd?: number } | undefined
  /** The plugin's library file for one workspace of a home. */
  library(dataDir: string, workspaceRoot: string): string
  stateDir(dataDir: string): string
}

const MODULES = {
  store: 'packages/knowledge-store/src/index.ts',
  runtime: 'packages/knowledge/src/runtime.ts',
  state: 'packages/host-extensions/src/profile/plugin-state.ts',
}

/** The product's knowledge modules, or undefined when the checkout has no knowledge plugin. */
export async function loadKnowledge(root = PRODUCT): Promise<Knowledge | undefined> {
  if (Object.values(MODULES).some((file) => !existsSync(join(root, file)))) return undefined
  const load = (file: string) => import(pathToFileURL(join(root, file)).href)
  const [store, runtime, state] = await Promise.all([
    load(MODULES.store),
    load(MODULES.runtime),
    load(MODULES.state),
  ])
  const stateDir = (dataDir: string): string =>
    state.pluginStateDirectory(join(dataDir, 'plugin-state'), PROFILE, PACKAGE_ID)
  return {
    open: store.openKnowledgeStore,
    parseCite: store.parseCite,
    stateDir,
    library: (dataDir, workspaceRoot) => runtime.knowledgeDbPath(stateDir(dataDir), workspaceRoot),
  }
}

/** Creates the plugin's private directories owner-only, as the Host would, and returns the library file. */
export function preparedLibrary(k: Knowledge, dataDir: string, workspace: string): string {
  for (const dir of [join(dataDir, 'plugin-state'), k.stateDir(dataDir)]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
  }
  return k.library(dataDir, realpathSync(workspace))
}

export const topTen = (store: KbStore, query: string, asOf?: number) =>
  store
    .search({ query, principal: READER, ...(asOf === undefined ? {} : { asOf }) })
    .hits.slice(0, 10)
    .map((h) => `${h.kind} ${h.uri}@v${h.seq}#L${h.lineStart}-${h.lineEnd} ${h.role}`)
