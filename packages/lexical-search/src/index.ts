export { type AliasMap, loadAliases, technicalAliases } from './aliases.js'
export {
  type Chunk,
  ensureIndex,
  type IndexedChunk,
  lastRebuild,
  listChunks,
  type RebuildNote,
  type RebuildReason,
  rebuildAll,
  removeDoc,
  SCHEMA as LEXICAL_SEARCH_VERSION,
  type SearchDocument,
  type SearchFilter,
  search,
  transaction,
  upsertDoc,
} from './fts.js'
export { bestPerDoc, fitHits, fuse } from './fuse.js'
export { buildQuery } from './query.js'
export { cjkTokens, normalize, tokenize, tokenizerVersion } from './tokenize.js'
