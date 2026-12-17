import { VERIFIED_HEAD_DDL } from './storage-sqlite-verified-head.js'

export const DDL = [
  `CREATE TABLE IF NOT EXISTS child_attendance (
     child_key TEXT PRIMARY KEY REFERENCES child_tasks(child_key) ON DELETE CASCADE,
     mode TEXT NOT NULL CHECK (mode IN ('attended', 'unattended', 'notify', 'refuse')))`,
  // `lane` is a BLOB for the same reason `key` below is, and it is the same value: a lane is the
  // register key for every register except harness/entry and artifact/job. Read back through a TEXT
  // column a lane stops at its first NUL, so the durable event and the register it keys disagreed -
  // and a register map rebuilt by replaying the ledger no longer matched the stored one. The
  // default is written as bytes so that a row inserted without a lane reads back as one too.
  `CREATE TABLE IF NOT EXISTS events (
     session_key TEXT NOT NULL, seq INTEGER NOT NULL, ts TEXT NOT NULL, id TEXT NOT NULL, type TEXT NOT NULL,
     lane BLOB NOT NULL DEFAULT x'6d61696e', v INTEGER NOT NULL DEFAULT 1,
     actor TEXT NOT NULL, origin TEXT NOT NULL, trust TEXT NOT NULL,
     register TEXT, ignorable INTEGER, surface_op TEXT, source_event_seqs TEXT, data TEXT NOT NULL,
     integrity_mode TEXT, integrity_prev TEXT, integrity_digest TEXT,
     PRIMARY KEY (session_key, seq))`,
  `CREATE INDEX IF NOT EXISTS events_type ON events (session_key, type, seq)`,
  // `key` is a BLOB, not TEXT. A register cell key is built by joining two halves with a NUL, and
  // the loss is on the way out, not on the way in: SQLite stores all the bytes it is given, but
  // hands a TEXT column back through a NUL-terminated C string, so two cells keyed `skill\0a` and
  // `skill\0b` were two distinct rows that both read back as `skill`. Nothing collided in storage
  // and a tombstone binding the whole key still deleted the right row; what broke was registers(),
  // which reported every harness/entry cell under its bare `kind` - and with it whatever
  // materialises from that call, core's log cache on resume. Bytes round-trip; text does not.
  `CREATE TABLE IF NOT EXISTS registers (
     session_key TEXT NOT NULL, register TEXT NOT NULL, key BLOB NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL,
     PRIMARY KEY (session_key, register, key))`,
  `CREATE TABLE IF NOT EXISTS writer_claims (
     session_key TEXT PRIMARY KEY, run_id TEXT NOT NULL, until INTEGER NOT NULL, ttl_ms INTEGER NOT NULL,
     generation INTEGER NOT NULL DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS writer_claim_owners (
     session_key TEXT PRIMARY KEY REFERENCES writer_claims(session_key) ON DELETE CASCADE,
     run_id TEXT NOT NULL, scope TEXT NOT NULL, pid INTEGER NOT NULL)`,
  // Older writers also upsert run_id, but cannot refresh this evidence, even for a reused run ID.
  `CREATE TRIGGER IF NOT EXISTS invalidate_writer_owner AFTER UPDATE OF run_id ON writer_claims
     BEGIN DELETE FROM writer_claim_owners WHERE session_key = OLD.session_key; END`,
  // Survives idle release so a former holder cannot reacquire after a same-run handoff.
  `CREATE TABLE IF NOT EXISTS writer_claim_tokens (
     session_key TEXT PRIMARY KEY REFERENCES sessions(session_key) ON DELETE CASCADE,
     run_id TEXT NOT NULL, instance TEXT NOT NULL, token TEXT NOT NULL)`,
  `CREATE TRIGGER IF NOT EXISTS invalidate_writer_token AFTER UPDATE OF run_id ON writer_claims
     BEGIN DELETE FROM writer_claim_tokens WHERE session_key = OLD.session_key; END`,
  `CREATE TRIGGER IF NOT EXISTS invalidate_idle_writer_token AFTER INSERT ON writer_claims
     BEGIN DELETE FROM writer_claim_tokens WHERE session_key = NEW.session_key; END`,
  // head_seq/head_digest are the append watermark; head_version = 1 with head_seq IS NULL means it was removed.
  `CREATE TABLE IF NOT EXISTS sessions (
     session_key TEXT PRIMARY KEY, format_version INTEGER NOT NULL DEFAULT 1, parent_key TEXT, boundary_seq INTEGER, created_at TEXT NOT NULL,
     head_version INTEGER NOT NULL DEFAULT 0 CHECK (head_version IN (0, 1)), head_seq INTEGER, head_digest TEXT)`,
  `CREATE TABLE IF NOT EXISTS child_tasks (
     child_key TEXT PRIMARY KEY, creation_id TEXT NOT NULL UNIQUE, parent_key TEXT NOT NULL,
     root_task_id TEXT NOT NULL, runtime_owner TEXT NOT NULL, kind TEXT NOT NULL,
     generation_depth INTEGER NOT NULL, generation_limit INTEGER NOT NULL, input_hash TEXT NOT NULL,
     input_text TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL, actor_id TEXT NOT NULL, budget_scope_id TEXT NOT NULL,
     ancestor_scope_ids TEXT NOT NULL, workspace_id TEXT, isolation TEXT NOT NULL,
     state TEXT NOT NULL, state_revision INTEGER NOT NULL, control_format INTEGER NOT NULL,
     attempt_id TEXT NOT NULL, creation_phase TEXT NOT NULL, creation_revision INTEGER NOT NULL,
     attempt_started_at INTEGER NOT NULL, deferred_fact TEXT, cancelled_fact TEXT)`,
  `CREATE INDEX IF NOT EXISTS child_tasks_parent ON child_tasks (parent_key)`,
  `CREATE INDEX IF NOT EXISTS child_tasks_root ON child_tasks (root_task_id)`,
  `CREATE INDEX IF NOT EXISTS child_tasks_creating ON child_tasks (child_key) WHERE creation_phase = 'creating'`,
  `CREATE TABLE IF NOT EXISTS budget_scopes (
     scope_id TEXT PRIMARY KEY, root_task_id TEXT NOT NULL, child_key TEXT, parent_scope_id TEXT,
     cap_micro TEXT NOT NULL, settled_micro TEXT NOT NULL, held_micro TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS budget_reservations (
     permit_id TEXT PRIMARY KEY, root_task_id TEXT NOT NULL, scope_ids TEXT NOT NULL,
     q_micro TEXT NOT NULL, effect_id TEXT NOT NULL, request_hash TEXT NOT NULL,
     writer_generation INTEGER NOT NULL, status TEXT NOT NULL)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS budget_reservations_root_effect ON budget_reservations (root_task_id, effect_id)`,
  `CREATE INDEX IF NOT EXISTS budget_held_effect ON budget_reservations (effect_id, permit_id) WHERE status = 'held'`,
  `CREATE TABLE IF NOT EXISTS cost_origins (
     origin_key TEXT PRIMARY KEY, micro TEXT NOT NULL, scope_ids TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS child_workspaces (
     workspace_id TEXT PRIMARY KEY, child_key TEXT NOT NULL, isolation TEXT NOT NULL,
     path TEXT NOT NULL, phase TEXT NOT NULL, root TEXT, branch TEXT)`,
  `CREATE INDEX IF NOT EXISTS child_workspaces_child ON child_workspaces (child_key)`,
  `CREATE TABLE IF NOT EXISTS child_ordinals (
     parent_key TEXT NOT NULL, effect_id TEXT NOT NULL, n INTEGER NOT NULL,
     PRIMARY KEY (parent_key, effect_id))`,
  `CREATE TABLE IF NOT EXISTS child_writer_gens (
     root_task_id TEXT PRIMARY KEY, generation INTEGER NOT NULL)`,
  'CREATE TABLE IF NOT EXISTS child_admissions (child_key TEXT PRIMARY KEY REFERENCES child_tasks(child_key) ON DELETE CASCADE, parent_seq INTEGER NOT NULL)',
  VERIFIED_HEAD_DDL,
  `CREATE TABLE IF NOT EXISTS ledger_context_sessions_v2 (
    session_key TEXT PRIMARY KEY REFERENCES sessions(session_key) ON DELETE CASCADE, metadata TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ledger_context_rows_v2 (
    session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE, seq INTEGER NOT NULL,
    fields TEXT NOT NULL, PRIMARY KEY(session_key, seq))`,
]
