import { createHash, createHmac, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { EvidenceStep, EvidenceStore, Principal } from '@agnes/cua-contract'
import { createDesktopEvidence } from './evidence.js'
import { historyIndex } from './history-index.js'
import { directory, present, requireSafe } from './mac-files.js'
import { ownerRef } from './mac-registry.js'

export function samePrincipal(p: Principal, owner: Principal) {
  return (
    p.actor === owner.actor &&
    p.session === owner.session &&
    p.lane === owner.lane &&
    p.profile === owner.profile &&
    p.generation === owner.generation
  )
}

function privateFile(path: string) {
  const file = lstatSync(path)
  requireSafe(file.isFile() && file.nlink === 1 && file.uid === process.getuid?.() && !(file.mode & 0o7077))
  return file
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
export function openMacHistory(home: string, visible: (owner: Principal) => boolean) {
  directory(home)
  const dir = join(home, 'mac-history')
  if (!present(dir)) mkdirSync(dir, { mode: 0o700 })
  requireSafe((directory(dir).mode & 0o077n) === 0n)
  const path = join(dir, 'history.sqlite')
  const secret = join(home, 'mac-history.key')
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
      CREATE TABLE IF NOT EXISTS captures (session TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS captures_at ON captures(at)`)
    const store = createDesktopEvidence({
      db,
      key,
      visible,
      authorize: (p, step: EvidenceStep & { consentId?: string; consentApp?: string }) =>
        consent(home, p, step.consentId, step.consentApp),
    })
    store.purge()
    return {
      ...store,
      index: historyIndex(db, key),
      // Charge the root chat before the native call, including failed attempts.
      // Reconnecting, changing lanes or restarting the helper cannot reset it.
      reserve(owner: Principal, maximum = 120) {
        requireSafe(visible(owner) && Number.isSafeInteger(maximum) && maximum > 0 && maximum <= 120)
        const scope = createHmac('sha256', key)
          .update(JSON.stringify([owner.actor, owner.profile, owner.session]))
          .digest('hex')
        const now = Date.now()
        db.prepare('DELETE FROM captures WHERE at<=?').run(now - 3600000)
        const result = db
          .prepare(`INSERT INTO captures SELECT ?,?
          WHERE (SELECT count(*) FROM captures WHERE session=?)<?`)
          .run(scope, now, scope, maximum)
        if (!result.changes) throw Error('RESOURCE_BUSY')
      },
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

export function macHistoryPorts(
  home: string,
  visible: (owner: Principal) => boolean,
  receipt: () => string | undefined,
  authorized: (app: string) => boolean,
  selectedApp: () => string | undefined,
) {
  let db: ReturnType<typeof openMacHistory> | undefined
  function open() {
    db ??= openMacHistory(home, visible)
    return db
  }
  function current(owner: Principal) {
    const id = receipt()
    return id && visible(owner) && consent(home, owner, id, selectedApp()) ? id : undefined
  }
  async function record(
    owner: Principal,
    step: EvidenceStep,
    take: Parameters<NonNullable<EvidenceStore['record']>>[2],
    signal: AbortSignal,
    validate?: () => void,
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
    await open().recordChecked(
      owner,
      privateStep,
      async (checkConsent) => {
        const check = () => {
          checkConsent()
          live()
        }
        check()
        return take(check)
      },
      signal,
      live,
    )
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
    reserve(owner: Principal, history = false) {
      if (history) requireSafe(current(owner))
      open().reserve(owner)
    },
    close: () => db?.close(),
  }
}
