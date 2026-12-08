import type { DatabaseSync } from 'node:sqlite'
import { type SearchDocument, transaction, upsertDoc } from '@agnes/lexical-search'
import {
  conversationHash,
  normalizeText,
  type RenderedTurn,
  renderTurns,
  sha256,
  splitConversation,
  splitDocument,
} from './split.js'
import {
  type IngestInput,
  KnowledgeError,
  MAX_SOURCE_BYTES,
  type SourceKind,
  type Trust,
  type Writer,
} from './types.js'

export type SourceRow = { id: number; uri: string; kind: SourceKind; principal: string | null }
export type VersionRow = {
  id: number
  source_id: number
  seq: number
  title: string
  origin_kind: 'text' | 'file' | 'web'
  origin: string | null
  trust: Trust
  state: 'live' | 'deleted'
  effective_at: number
  valid_to: number | null
  captured_at: number
  content_hash: string
  text: string
}
export type TurnRow = {
  version_id: number
  ord: number
  role: 'user' | 'assistant'
  line_start: number
  line_end: number
}
export type IngestResult = { uri: string; seq: number; created: boolean; passages: number; trust: Trust }

const MAX_URI = 512

export function checkUri(uri: string): void {
  if (typeof uri !== 'string' || uri.length < 1 || uri.length > MAX_URI || /[\s\p{Cc}\]#]/u.test(uri))
    throw new KnowledgeError(
      'KB_BAD_URI',
      `A uri has 1-${MAX_URI} characters and no whitespace, control characters, "]" or "#".`,
    )
}

export function checkTime(value: number | undefined, name: string): void {
  if (value !== undefined && !Number.isSafeInteger(value))
    throw new KnowledgeError('KB_BAD_TIME', `${name} is not a valid time.`)
}

/** The principal rows are written under; `''` is never a writer. */
export function writerPrincipal(w: Writer): string | null {
  if (w.principal === null) return null
  if (typeof w.principal !== 'string' || w.principal === '')
    throw new KnowledgeError(
      'KB_NO_PRINCIPAL',
      'This session has no owner, so it cannot write to the knowledge base.',
    )
  return w.principal
}

export const versionColumns =
  'v.id, v.source_id, v.seq, v.title, v.origin_kind, v.origin, v.trust, v.state, v.effective_at, v.valid_to, v.captured_at, v.content_hash, v.text'

export function currentVersion(db: DatabaseSync, sourceId: number): VersionRow | undefined {
  return db
    .prepare(`SELECT ${versionColumns} FROM kb_versions v WHERE v.source_id = ? AND v.valid_to IS NULL`)
    .get(sourceId) as VersionRow | undefined
}

export function turnsOf(db: DatabaseSync, versionId: number): TurnRow[] {
  return db.prepare('SELECT * FROM kb_turns WHERE version_id = ? ORDER BY ord').all(versionId) as TurnRow[]
}

/** The index document of a live version: `v:<version id>`. */
export function versionDocument(db: DatabaseSync, version: VersionRow, kind: SourceKind): SearchDocument {
  const chunks =
    kind === 'conversation'
      ? splitConversation(
          version.text,
          turnsOf(db, version.id).map((turn) => ({ lineStart: turn.line_start, lineEnd: turn.line_end })),
        )
      : splitDocument(version.text)
  return { doc: `v:${version.id}`, title: version.title, fingerprint: version.content_hash, chunks }
}

/**
 * Finds the source `w` writes to: its own, else a shared one it may not change (`KB_READ_ONLY`).
 * A uri names either one shared source or principals' own sources, never both, so one cite names
 * one source: a principal cannot shadow a shared uri, and a shared writer cannot take a uri a
 * principal already owns (`KB_CONFLICT`).
 */
function writableSource(
  db: DatabaseSync,
  uri: string,
  principal: string | null,
): SourceRow | 'read-only' | 'owned' | undefined {
  const own = db
    .prepare("SELECT * FROM kb_sources WHERE uri = ? AND COALESCE(principal, '') = ?")
    .get(uri, principal ?? '') as SourceRow | undefined
  if (own) return own
  if (principal === null) {
    const owned = db.prepare('SELECT 1 FROM kb_sources WHERE uri = ? AND principal IS NOT NULL').get(uri)
    return owned ? 'owned' : undefined
  }
  const shared = db.prepare('SELECT 1 FROM kb_sources WHERE uri = ? AND principal IS NULL').get(uri)
  return shared ? 'read-only' : undefined
}

function readOnly(uri: string): KnowledgeError {
  return new KnowledgeError('KB_READ_ONLY', `${uri} is a shared source; tools cannot change it.`)
}

type Content = { kind: SourceKind; text: string; hash: string; turns: RenderedTurn[] }

function contentOf(input: IngestInput): Content | undefined {
  if ('deleted' in input) return undefined
  if ('turns' in input) {
    const rendered = renderTurns(input.turns)
    if (input.turns.every((turn) => normalizeText(turn.text).trim() === ''))
      throw new KnowledgeError('KB_EMPTY', 'The conversation has no text.')
    checkSize(rendered.text)
    return {
      kind: 'conversation',
      text: rendered.text,
      hash: conversationHash(input.turns),
      turns: rendered.turns,
    }
  }
  checkSize(input.text)
  const text = normalizeText(input.text)
  if (text.trim() === '') throw new KnowledgeError('KB_EMPTY', 'The text is empty.')
  return { kind: 'document', text, hash: sha256(text), turns: [] }
}

function checkSize(text: string): void {
  if (Buffer.byteLength(text, 'utf8') > MAX_SOURCE_BYTES)
    throw new KnowledgeError('KB_TOO_LARGE', 'The source is larger than 2 MiB.')
}

export function ingest(db: DatabaseSync, input: IngestInput, w: Writer, now: number): IngestResult {
  const principal = writerPrincipal(w)
  checkUri(input.uri)
  checkTime(input.effectiveAt, 'effectiveAt')
  const content = contentOf(input)
  return transaction(db, () => {
    const found = writableSource(db, input.uri, principal)
    if (found === 'read-only') throw readOnly(input.uri)
    if (found === 'owned') {
      if (!content) throw new KnowledgeError('KB_NOT_FOUND', `No such record: [kb:${input.uri}].`)
      throw new KnowledgeError(
        'KB_CONFLICT',
        `${input.uri} is already a principal's own source; a shared source cannot take the same uri.`,
      )
    }
    const current = found ? currentVersion(db, found.id) : undefined
    const effectiveAt = input.effectiveAt ?? now
    if (effectiveAt > now || (current && effectiveAt < current.effective_at))
      throw new KnowledgeError(
        'KB_TIME_ORDER',
        'effectiveAt must not be earlier than the current version or later than now.',
      )
    const trust: Trust = input.trust ?? (input.origin.kind === 'file' ? 'trusted' : 'untrusted')
    const origin = input.origin.ref ?? null
    if (!content) {
      if (!found || !current) throw new KnowledgeError('KB_NOT_FOUND', `No such record: [kb:${input.uri}].`)
      if (current.state === 'deleted')
        return { uri: input.uri, seq: current.seq, created: false, passages: 0, trust: current.trust }
      const seq = insertVersion(db, found.id, current, {
        title: input.title ?? current.title,
        originKind: input.origin.kind,
        origin,
        trust: current.trust,
        state: 'deleted',
        effectiveAt,
        capturedAt: now,
        hash: sha256(''),
        text: '',
      }).seq
      return { uri: input.uri, seq, created: true, passages: 0, trust: current.trust }
    }
    if (found && found.kind !== content.kind)
      throw new KnowledgeError(
        'KB_CONFLICT',
        `${input.uri} is a ${found.kind}; it cannot take a ${content.kind}.`,
      )
    if (
      current?.state === 'live' &&
      current.content_hash === content.hash &&
      current.origin_kind === input.origin.kind &&
      current.origin === origin
    ) {
      const passages = db
        .prepare('SELECT count(*) AS n FROM chunks WHERE doc = ?')
        .get(`v:${current.id}`) as { n: number }
      return { uri: input.uri, seq: current.seq, created: false, passages: passages.n, trust: current.trust }
    }
    const sourceId =
      found?.id ??
      Number(
        db
          .prepare('INSERT INTO kb_sources(uri, kind, principal) VALUES(?,?,?)')
          .run(input.uri, content.kind, principal).lastInsertRowid,
      )
    const version = insertVersion(db, sourceId, current, {
      title: input.title || input.uri,
      originKind: input.origin.kind,
      origin,
      trust,
      state: 'live',
      effectiveAt,
      capturedAt: now,
      hash: content.hash,
      text: content.text,
    })
    const turn = db.prepare(
      'INSERT INTO kb_turns(version_id, ord, role, line_start, line_end) VALUES(?,?,?,?,?)',
    )
    for (const [ord, t] of content.turns.entries()) turn.run(version.id, ord, t.role, t.lineStart, t.lineEnd)
    const document = versionDocument(db, version, content.kind)
    upsertDoc(db, document)
    return { uri: input.uri, seq: version.seq, created: true, passages: document.chunks.length, trust }
  })
}

type NewVersion = {
  title: string
  originKind: 'text' | 'file' | 'web'
  origin: string | null
  trust: Trust
  state: 'live' | 'deleted'
  effectiveAt: number
  capturedAt: number
  hash: string
  text: string
}

function insertVersion(
  db: DatabaseSync,
  sourceId: number,
  current: VersionRow | undefined,
  v: NewVersion,
): VersionRow {
  if (current) db.prepare('UPDATE kb_versions SET valid_to = ? WHERE id = ?').run(v.effectiveAt, current.id)
  const seq = (current?.seq ?? 0) + 1
  const id = Number(
    db
      .prepare(
        `INSERT INTO kb_versions(source_id, seq, title, origin_kind, origin, trust, state, effective_at, valid_to,
          captured_at, content_hash, text) VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?)`,
      )
      .run(
        sourceId,
        seq,
        v.title,
        v.originKind,
        v.origin,
        v.trust,
        v.state,
        v.effectiveAt,
        v.capturedAt,
        v.hash,
        v.text,
      ).lastInsertRowid,
  )
  return {
    id,
    source_id: sourceId,
    seq,
    title: v.title,
    origin_kind: v.originKind,
    origin: v.origin,
    trust: v.trust,
    state: v.state,
    effective_at: v.effectiveAt,
    valid_to: null,
    captured_at: v.capturedAt,
    content_hash: v.hash,
    text: v.text,
  }
}
