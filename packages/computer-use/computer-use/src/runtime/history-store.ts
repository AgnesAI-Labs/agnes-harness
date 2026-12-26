import { createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ownerRef } from '@agnes/cua/owner'
import type { EvidenceStep, EvidenceStore, Principal } from '@agnes/cua-contract'
import { directory, present, privateFile, requireSafe, storePath } from './desktop-files.js'
import { createDesktopEvidence } from './evidence.js'
import { historyIndex } from './history-index.js'
import { pixelWaitSamples } from './vision.js'

type Charge = 'screenshot' | 'wait' | 'history' | 'reuse'
const hourlyLimit = 120
const maxCaptures = 1200
// Only the trusted owner can configure the device limits. No fields
// from the tool, receipt or captured page participate in quota selection.
type HistoryLimits = Readonly<{
  captures?: number
  screenshots?: number
  waitSamples?: number
  writes?: number
  retainedBytes?: number
}>

function limit(value: number | undefined, ceiling: number) {
  if (value === undefined) return ceiling
  requireSafe(Number.isSafeInteger(value) && value >= 0)
  return Math.min(value, ceiling)
}

function transaction(db: DatabaseSync, run: () => void) {
  try {
    db.exec('BEGIN IMMEDIATE')
    run()
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    if (error instanceof Error && 'errcode' in error && (error.errcode === 5 || error.errcode === 6))
      throw Error('RESOURCE_BUSY')
    throw error
  }
}

function captureBudget(
  db: DatabaseSync,
  key: Buffer,
  visible: (owner: Principal) => boolean,
  limits: HistoryLimits,
) {
  const total = limit(limits.captures ?? hourlyLimit, maxCaptures)
  // Preserve one explicit baseline per two wait samples, even when
  // optional history recaptures compete for the remaining capacity.
  const backgroundShare = (n: number) => n - Math.ceil(n / (1 + pixelWaitSamples))
  const background = backgroundShare(Math.min(total, hourlyLimit))
  const screenshots = limit(limits.screenshots, total)
  const recaptures = backgroundShare(screenshots)
  const samples = limit(limits.waitSamples, background)
  const writes = limit(limits.writes, hourlyLimit)
  // A two-column store cannot record a charge kind. Keep its outstanding
  // debt in place, counting each row against every limit until expiry. Never
  // rewrite a previous schema while another owner may be using it.
  const columns = db
    .prepare("SELECT name FROM pragma_table_info('captures') ORDER BY cid")
    .all()
    .map((row) => row.name)
    .join(',')
  requireSafe(columns === 'session,at' || columns === 'session,at,kind')
  const untyped = columns === 'session,at'
  // Keep one debit in captures for every reservation, including for readers
  // that predate charge types. The optional classification has no authority
  // without its original debit. Missing metadata always counts conservatively.
  if (untyped)
    db.exec(`CREATE TABLE IF NOT EXISTS capture_kinds (
      debit INTEGER PRIMARY KEY, session TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL
    )`)
  const expire = db.prepare('DELETE FROM captures WHERE at<=?')
  const expireKinds = untyped ? db.prepare('DELETE FROM capture_kinds WHERE at<=?') : undefined
  const reservations = untyped
    ? `SELECT c.session, coalesce(k.kind, 'unclassified') AS kind FROM captures c
       LEFT JOIN capture_kinds k ON c.rowid=k.debit AND c.session=k.session AND c.at=k.at`
    : 'SELECT session, kind FROM captures'
  const usage = db.prepare(`SELECT
    count(*) FILTER (WHERE kind!='reuse') AS total,
    count(*) FILTER (WHERE kind!='reuse' AND session=?) AS chat,
    count(*) FILTER (WHERE kind NOT IN ('wait','reuse')) AS screenshots,
    count(*) FILTER (WHERE kind NOT IN ('screenshot','wait','reuse')) AS recaptures,
    count(*) FILTER (WHERE kind NOT IN ('screenshot','history','reuse')) AS samples,
    count(*) FILTER (WHERE kind NOT IN ('screenshot','reuse')) AS background,
    count(*) FILTER (WHERE kind NOT IN ('screenshot','wait')) AS writes
    FROM (${reservations})`)
  const add = db.prepare(
    untyped
      ? 'INSERT INTO captures(session,at) VALUES (?,?)'
      : 'INSERT INTO captures(session,at,kind) VALUES (?,?,?)',
  )
  const classify = untyped
    ? db.prepare('INSERT INTO capture_kinds(debit,session,at,kind) VALUES (?,?,?,?)')
    : undefined
  return (owner: Principal, maximum = maxCaptures, kind: Charge = 'screenshot') => {
    requireSafe(visible(owner) && Number.isSafeInteger(maximum) && maximum > 0 && maximum <= maxCaptures)
    requireSafe(['screenshot', 'wait', 'history', 'reuse'].includes(kind))
    const scope = createHmac('sha256', key)
      .update(JSON.stringify([owner.actor, owner.profile, owner.session]))
      .digest('hex')
    // WaitResult carries no sample count. Reserve the whole authorized poll
    // atomically and never infer unused samples from timeout or cancellation.
    const frames = kind === 'wait' ? pixelWaitSamples : kind === 'reuse' ? 0 : 1
    transaction(db, () => {
      const now = Date.now()
      expire.run(now - 3600000)
      expireKinds?.run(now - 3600000)
      const counts = usage.get(scope)
      requireSafe(counts)
      if (
        (frames && (Number(counts.total) + frames > total || Number(counts.chat) + frames > maximum)) ||
        ((kind === 'screenshot' || kind === 'history') && Number(counts.screenshots) >= screenshots) ||
        (kind === 'history' && Number(counts.recaptures) >= recaptures) ||
        (kind === 'wait' && Number(counts.samples) + frames > samples) ||
        ((kind === 'wait' || kind === 'history') && Number(counts.background) + frames > background) ||
        ((kind === 'reuse' || kind === 'history') && Number(counts.writes) >= writes)
      )
        throw Error('CAPTURE_LIMIT')
      for (let i = 0; i < Math.max(1, frames); i++) {
        if (classify) classify.run(add.run(scope, now).lastInsertRowid, scope, now, kind)
        else add.run(scope, now, kind)
      }
    })
  }
}

// The Desktop consent receipt is delivered after pairing on the local owner
// socket. It never enters a helper offer, tool argument or remembered app grant.
function consent(home: string, principal: Principal, id: unknown, app: unknown) {
  if (typeof app !== 'string' || !/^[a-f0-9]{64}$/.test(app)) return
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return
  const file = join(home, 'desktop-history.json')
  if (!present(file)) return
  requireSafe(privateFile(file).size <= 65536)
  const rows = JSON.parse(readFileSync(file, 'utf8'))
  requireSafe(Array.isArray(rows))
  const row = rows.find((r) => r.id === id)
  if (!row || !Number.isSafeInteger(row.until) || row.until <= Date.now()) return
  const owner = ownerRef({ home, profile: principal.profile })
  const scope = createHash('sha256')
    .update(JSON.stringify([owner, principal.actor, principal.session, app]))
    .digest('hex')
  if (row.app !== app || row.scope !== scope) return
  const epoch = join(home, 'desktop-history-' + owner + '.epoch')
  if (row.owner !== owner || !present(epoch)) return
  requireSafe(privateFile(epoch).size === 32)
  if (row.epoch !== readFileSync(epoch).toString('hex')) return
  requireSafe(
    Number.isSafeInteger(row.revision) && row.revision > 0 && [3600000, 86400000].includes(row.duration),
  )
  return {
    revision: row.revision as number,
    grantRevision: 1,
    readPixels: true,
    historyScreenshots: true,
    retentionMs: row.duration as number,
    expiresAt: row.until as number,
  }
}

// The Host supplies authenticated session visibility even when the helper is
// offline. Never open this store from a renderer-supplied principal or path.
export function openDesktopHistory(
  home: string,
  visible: (owner: Principal) => boolean,
  limits: HistoryLimits = {},
) {
  directory(home)
  const dir = storePath(home, 'history')
  if (!present(dir)) mkdirSync(dir, { mode: 0o700 })
  requireSafe((directory(dir).mode & 0o077n) === 0n)
  const path = join(dir, 'history.sqlite')
  const secret = dir + '.key'
  if (!present(secret)) {
    requireSafe(!present(path))
    writeFileSync(secret, randomBytes(32), { flag: 'wx', mode: 0o600 })
  }
  requireSafe(privateFile(secret).size === 32)
  const key = readFileSync(secret)
  if (!present(path)) writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
  privateFile(path)
  const db = new DatabaseSync(path)
  try {
    db.exec(`PRAGMA trusted_schema=OFF;
      CREATE TABLE IF NOT EXISTS captures (session TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS captures_at ON captures(at)`)
    const reserve = captureBudget(db, key, visible, limits)
    const store = createDesktopEvidence({
      db,
      key,
      visible,
      reserve(owner, source) {
        requireSafe(source === 'history' || source === 'reuse')
        reserve(owner, hourlyLimit, source)
      },
      retainedBytes: limits.retainedBytes,
      authorize: (p, step: EvidenceStep & { consentId?: string; consentApp?: string }) =>
        consent(home, p, step.consentId, step.consentApp),
    })
    store.purge()
    return {
      ...store,
      index: historyIndex(db, key),
      reserve,
      close() {
        store.dispose()
        key.fill(0)
        db.close()
      },
    }
  } catch (error) {
    key.fill(0)
    db.close()
    throw error
  }
}

export function desktopHistoryPorts(
  home: string,
  visible: (owner: Principal) => boolean,
  receipt: () => string | undefined,
  authorized: (app: string) => boolean,
  selectedApp: () => string | undefined,
  limits: HistoryLimits = {},
) {
  let db: ReturnType<typeof openDesktopHistory> | undefined
  function open() {
    db ??= openDesktopHistory(home, visible, limits)
    return db
  }
  function current(owner: Principal) {
    const id = receipt()
    return id && visible(owner) && consent(home, owner, id, selectedApp()) ? id : undefined
  }
  function reserve(owner: Principal, kind: Charge = 'screenshot') {
    if (kind === 'history' || kind === 'reuse') requireSafe(current(owner))
    open().reserve(owner, maxCaptures, kind)
  }
  async function record(
    owner: Principal,
    step: EvidenceStep,
    take: Parameters<NonNullable<EvidenceStore['record']>>[2],
    signal: AbortSignal,
    validate?: () => void,
    source: 'history' | 'reuse' = 'reuse',
  ) {
    signal.throwIfAborted()
    const consentId = current(owner)
    const consentApp = selectedApp()
    if (!consentId || !consentApp || !authorized(step.appIdentity)) return
    const privateStep = { ...step, consentId, consentApp }
    const live = () => {
      signal.throwIfAborted()
      requireSafe(
        authorized(step.appIdentity) && selectedApp() === consentApp && current(owner) === consentId,
      )
      validate?.()
    }
    open().index.remember(owner)
    await open().recordChecked(owner, privateStep, take, signal, live, source)
  }
  const evidence: EvidenceStore = {
    record,
    async append() {
      throw Error('EVIDENCE_UNAVAILABLE')
    },
    list: (...args) => open().list(...args),
    fetch: (...args) => open().fetch(...args),
    invalidate: (...args) => open().invalidate(...args),
  }
  return {
    evidence,
    settle(...args: Parameters<ReturnType<typeof historyIndex>['settle']>) {
      try {
        if (!current(args[0])) return
        open().index.settle(...args)
      } catch {
        // A failed optional projection must never turn a dispatched action into a retry.
        console.warn('Desktop history record unavailable')
      }
    },
    current,
    record,
    reserve,
    close: () => db?.close(),
  }
}
