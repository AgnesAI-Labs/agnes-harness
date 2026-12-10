import type { MemoryFile, MemoryRecallHit, MemoryRecallQuery, MemorySettings } from '@agnes/extension-api'
import { fitHits } from '@agnes/lexical-search'
import { chunkView } from './chunker.js'
import { buildIndexView } from './consistency.js'
import { fault } from './content.js'
import type { MetaStore } from './meta.js'
import { managedParagraphRanges } from './paragraphs.js'
import type { MemoryPipeline, RecallEnvironment, ViewContext } from './pipeline.js'
import { readDocuments, SearchIndex } from './search-index.js'
import type { MemoryView } from './view.js'

function cap(value: number | undefined, fallback: number, maximum: number) {
  return value === undefined || !Number.isFinite(value)
    ? fallback
    : Math.max(0, Math.min(Math.floor(value), maximum))
}

export function liveDocuments(pipeline: MemoryPipeline, ctx: ViewContext, settings: MemorySettings) {
  const views = new Map(
    ctx.files.map((file) => [file.path, buildIndexView(file, pipeline.collectHideRanges(file, ctx))]),
  )
  return readDocuments(ctx.files, views, settings)
}

function recall(
  query: MemoryRecallQuery,
  env: RecallEnvironment,
  indexFor: (meta: MetaStore) => SearchIndex,
) {
  const hits: MemoryRecallHit[] = []
  const settings = env.meta.store.configuration()
  const collect = (layer: 'workspace' | 'user') => {
    const files = layer === 'workspace' ? env.workspaceFiles : env.userFiles
    const views = layer === 'workspace' ? env.workspaceViews : env.userViews
    const index = indexFor(layer === 'workspace' ? env.meta : env.userMeta)
    const ranges = layer === 'workspace' ? env.workspaceRanges : env.userRanges
    const docs = readDocuments(files, views, settings, ranges)
    const byPath = new Map(docs.map((doc) => [doc.file.path, doc]))
    const chunks = new Map<string, ReturnType<typeof chunkView>>()
    const { liveDocs } = env
    for (const hit of index.query(query.query, files, docs, liveDocs && (() => liveDocs(layer)))) {
      const doc = byPath.get(hit.doc)
      if (!doc || doc.fingerprint !== hit.fingerprint) continue
      const visible = chunks.get(hit.doc) ?? chunkView(doc.file, doc.view)
      chunks.set(hit.doc, visible)
      const part = visible[hit.ord]
      if (!part || part.text !== hit.text) continue
      // The heading path only feeds ranking; hits keep the fields they always had.
      const { title: _title, ...rest } = part
      hits.push({ layer, ...rest, score: hit.score })
    }
  }
  collect('workspace')
  if (query.includeUser && env.userEnabled && settings.userEnabled) collect('user')
  hits.sort((a, b) => b.score - a.score)
  const fitted = fitHits(hits, cap(query.limit, 8, 32), cap(query.maxBytes, 6144, 16384))
  return {
    revision: env.revision,
    truncated: fitted.truncated,
    hits: fitted.hits.map((hit) => ({
      ...hit,
      lineEnd: hit.lineStart + hit.text.replace(/\n$/, '').split('\n').length - 1,
    })),
  }
}

export type RetrievalHandle = Readonly<{
  refreshIndex(ctx: ViewContext): void
  rebuildIndex(
    meta: MetaStore,
    files: readonly MemoryFile[],
    views: ReadonlyMap<string, MemoryView>,
    settings: MemorySettings,
  ): number
  inspectIndexedChunks(
    meta: MetaStore,
  ): ReadonlyArray<{ path: string; lineStart: number; lineEnd: number; text: string }>
}>

const retrievalHandles = new WeakMap<MemoryPipeline, RetrievalHandle>()

export function retrievalOf(pipeline: MemoryPipeline): RetrievalHandle | undefined {
  return retrievalHandles.get(pipeline)
}

export function registerRetrieval(pipeline: MemoryPipeline): RetrievalHandle {
  const existing = retrievalHandles.get(pipeline)
  if (existing) return existing
  let closed = false
  const indexes = new Map<MetaStore, SearchIndex>()
  const indexFor = (meta: MetaStore) => {
    if (closed) throw fault('MEMORY_RECALL_UNAVAILABLE')
    let index = indexes.get(meta)
    if (!index) {
      index = new SearchIndex(meta)
      indexes.set(meta, index)
    }
    return index
  }
  // Phase 0's default managed-paragraph filter covers workspace memory. Apply the
  // same registry-backed read rules to the optional user index.
  pipeline.addViewFilter((file, ctx) =>
    ctx.layer === 'user' && file.path === 'MEMORY.md'
      ? managedParagraphRanges(file.content, ctx.validity).ranges
      : [],
  )
  pipeline.addObserver((_intent, _committed, ctx) => {
    try {
      indexFor(ctx.meta).committed(liveDocuments(pipeline, ctx, ctx.meta.store.configuration()))
    } catch {
      // Markdown and audit are durable. Recall can reconcile a missed update, or an explicit rebuild can repair corruption.
    }
  })
  pipeline.setRecall(async (query, env) => recall(query, env, indexFor))
  pipeline.addCloseHook(() => {
    closed = true
    for (const index of indexes.values()) index.close()
    indexes.clear()
  })
  const handle: RetrievalHandle = Object.freeze({
    refreshIndex(ctx) {
      indexFor(ctx.meta).committed(liveDocuments(pipeline, ctx, ctx.meta.store.configuration()))
    },
    rebuildIndex(meta, files, views, settings) {
      const docs = readDocuments(files, views, settings)
      const index = indexFor(meta)
      index.rebuildIndex(docs)
      return index.inspectIndexedChunks().length
    },
    inspectIndexedChunks(meta) {
      return indexFor(meta).inspectIndexedChunks()
    },
  })
  retrievalHandles.set(pipeline, handle)
  return handle
}
