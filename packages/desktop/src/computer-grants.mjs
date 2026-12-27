import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, normalize } from 'node:path'

const digest = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const hex = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const positive = (n) => Number.isSafeInteger(n) && n > 0
function check(ok) {
  if (!ok) throw Error('Invalid desktop grant')
}

export function save(file, data) {
  const staging = file + '.' + randomUUID()
  try {
    writeFileSync(staging, data, { mode: 0o600, flag: 'wx' })
    renameSync(staging, file)
  } finally {
    rmSync(staging, { force: true })
  }
}

function privateBytes(file) {
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (!info) return
  const privateInfo =
    typeof process.getuid === 'function' ? info.uid === process.getuid() && !(info.mode & 0o7077) : true
  check(info.isFile() && info.nlink === 1 && privateInfo)
  return readFileSync(file)
}

function read(file, decode = (bytes) => bytes.toString()) {
  const bytes = privateBytes(file)
  if (bytes) return JSON.parse(decode(bytes))
}

// Both files live in the user's private Desktop home. Authentication detects
// changes to the grant file alone, not an attacker with access to both files.
function grantStore(home) {
  const file = join(home, 'desktop-access-v4.bin')
  const keyFile = join(home, 'desktop-access-v4.key')
  function key(create) {
    const bytes = privateBytes(keyFile)
    if (bytes) {
      check(bytes.length === 32)
      return bytes
    }
    check(create && !lstatSync(file, { throwIfNoEntry: false }))
    const fresh = randomBytes(32)
    writeFileSync(keyFile, fresh, { mode: 0o600, flag: 'wx' })
    return fresh
  }
  return {
    load() {
      return read(file, (bytes) => {
        check(bytes.length > 28)
        const decipher = createDecipheriv('aes-256-gcm', key(false), bytes.subarray(0, 12))
        decipher.setAuthTag(bytes.subarray(12, 28))
        return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString()
      })
    },
    write(state) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key(true), iv)
      const data = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()])
      save(file, Buffer.concat([iv, cipher.getAuthTag(), data]))
    },
    clear() {
      rmSync(file, { force: true })
    },
  }
}

// One scope version covers ordinary open, operation and transient single-window
// pixels. It never conveys clipboard, retention or independent action approval.
const scopeVersion = 1
export function computerGrants(home) {
  const store = grantStore(home)
  const preferences = join(home, 'desktop-control-prefs.json')
  let prefs = read(preferences) ?? { mode: 'app', generation: 1, animations: true }
  check(
    ['app', 'step'].includes(prefs.mode) &&
      positive(prefs.generation) &&
      typeof prefs.animations === 'boolean',
  )
  let saved
  let revision = Date.now()
  const sessions = new Map()
  const chats = new Map()
  const pending = new Map()
  const revoked = new Map()
  // Brief in-memory evidence of a completed verify. Never retain the socket,
  // signature or any other means of reactivating the execution lease.
  const completed = new Map()
  function receiptOwner({
    actor,
    session,
    lane,
    profile,
    historyOwner,
    toolUseId,
    approvalDecisionId,
    approvalRevision,
  }) {
    return digest([
      actor,
      session,
      lane,
      profile,
      historyOwner,
      toolUseId,
      approvalDecisionId,
      approvalRevision,
    ])
  }
  function remember(request, scope, value) {
    if (!request.decisionId) return
    if (completed.size >= 1024) completed.delete(completed.keys().next().value)
    completed.set(request.decisionId, {
      owner: receiptOwner(request),
      revision: value.record.revision,
      chat: scope.signal,
      grant: value.lifetime.signal,
      until: performance.now() + 60000,
    })
  }
  function receipt(request) {
    const { decisionId } = request
    check(hex(decisionId))
    const row = completed.get(decisionId)
    if (
      !row ||
      row.until <= performance.now() ||
      row.chat.aborted ||
      row.grant.aborted ||
      row.owner !== receiptOwner(request)
    )
      return { decisionId, committed: false }
    return { decisionId, committed: true, grantRevision: row.revision }
  }

  function grant(record, term, scope) {
    const local = scope?.local
    const id = digest([term, record.key, local, record.revision])
    return { id, record, term, local, chat: scope?.chat, lifetime: new AbortController() }
  }
  function persistent() {
    if (saved) return saved
    const state = store.load()
    const rows = new Map()
    if (state !== undefined) {
      check(state?.version === 4 && positive(state.generation) && Array.isArray(state.grants))
      if (state.generation === prefs.generation) {
        for (const row of state.grants) {
          check(
            hex(row.key) &&
              !rows.has(row.key) &&
              row.scopeVersion === scopeVersion &&
              positive(row.revision) &&
              positive(row.grantedAt) &&
              typeof row.name === 'string' &&
              row.name.length <= 255 &&
              typeof row.bundle === 'string' &&
              row.bundle.length <= 255,
          )
          revision = Math.max(revision, row.revision)
          rows.set(row.key, grant(row, 'persistent'))
        }
      }
    }
    saved = rows
    return rows
  }
  function write(rows) {
    const grants = Array.from(rows.values(), (g) => g.record)
    store.write({ version: 4, generation: prefs.generation, grants })
    saved = rows
  }
  function scope({ actor, historyOwner, profile, session, lane }, { identity, strong, binding }) {
    const principal = JSON.parse(actor)
    check(
      Array.isArray(principal) &&
        principal.length === 3 &&
        principal.every((part) => typeof part === 'string' && part.length > 0),
    )
    check(lane === undefined || (typeof lane === 'string' && lane.length > 0 && lane.length <= 512))
    if (profile !== undefined)
      check(
        typeof profile === 'string' &&
          profile &&
          !/[/\\\0]/.test(profile) &&
          profile !== '.' &&
          profile !== '..',
      )
    else check(hex(historyOwner))
    const [org, user, integrity] = principal
    // Match the Host's ownerRef for chat deletion even with history disabled.
    const owner = profile === undefined ? historyOwner : digest([normalize(home).replace(/\/$/, ''), profile])
    if (historyOwner !== undefined) check(historyOwner === owner)
    // Native weak identity includes PID and process launch time.
    const app = strong ? identity : ['weak', identity, binding]
    const key = digest([org, user, owner, integrity, prefs.mode, app])
    // A deletion covers all lanes of the chat. A session grant covers only
    // the requesting lane, including a distinct namespace for unlabelled callers.
    const chat = digest([owner, session])
    if (!chats.has(chat)) chats.set(chat, new AbortController())
    return { key, chat, local: digest([key, chat, lane]), strong, signal: chats.get(chat).signal }
  }
  function lookup(scope) {
    return sessions.get(scope.local) ?? (scope.strong ? persistent().get(scope.key) : undefined)
  }
  function current(scope, value) {
    scope.signal.throwIfAborted()
    value.lifetime.signal.throwIfAborted()
    const rows = value.term === 'persistent' ? persistent() : sessions
    check(rows.get(value.term === 'persistent' ? scope.key : scope.local) === value)
  }

  // Only share the UI decision. Every waiter still signs its own offer and
  // must independently redeem it before the caller gains a live binding.
  async function begin(scope, app, signal, ask, onWaiting) {
    signal.throwIfAborted()
    const existing = lookup(scope)
    if (existing) return { value: existing, reused: true }
    let group = pending.get(scope.local)
    if (!group) {
      const card = new AbortController()
      const ready = Promise.withResolvers()
      const canPersist = scope.strong
      const answer = ask(canPersist, card.signal)
      group = { scope, card, ready, count: 0, waiting: true }
      pending.set(scope.local, group)
      answer
        .then((term) => {
          group.waiting = false
          if (card.signal.aborted) return
          if (!term || term === 'cancel') return ready.resolve()
          check(term === 'session' || (term === 'persistent' && canPersist))
          const record = {
            key: scope.key,
            name: app.name,
            bundle: app.bundle,
            scopeVersion,
            revision: ++revision,
            grantedAt: Date.now(),
          }
          ready.resolve({ value: grant(record, term, term === 'session' ? scope : undefined) })
        })
        .catch((error) => {
          group.waiting = false
          ready.reject(error)
        })
    }
    group.count++
    let active = true
    const finish = () => {
      if (!active) return
      active = false
      signal.removeEventListener('abort', abort)
      if (--group.count === 0) {
        if (pending.get(scope.local) === group) pending.delete(scope.local)
        group.card.abort()
      }
    }
    const cancelled = Promise.withResolvers()
    const abort = () => {
      finish()
      cancelled.reject(signal.reason)
    }
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    try {
      // One card may serve several Hosts. Later joiners can reuse an answer
      // during verification without reporting another human wait.
      if (group.waiting && !signal.aborted) onWaiting?.()
      const result = await Promise.race([group.ready.promise, cancelled.promise])
      signal.throwIfAborted()
      if (result) return { ...result, finish }
      finish()
    } catch (error) {
      finish()
      throw error
    }
  }
  function commit(scope, decision) {
    const { value, reused } = decision
    scope.signal.throwIfAborted()
    value.lifetime.signal.throwIfAborted()
    if (reused || lookup(scope) === value) return current(scope, value)
    check(!lookup(scope) && value.record.revision > (revoked.get(scope.key) ?? 0))
    if (value.term === 'persistent') {
      check(scope.strong)
      write(new Map(persistent()).set(scope.key, value))
    } else sessions.set(scope.local, value)
    for (const [local, group] of pending) {
      if (group.scope.key !== scope.key || (local !== scope.local && value.term !== 'persistent')) continue
      pending.delete(local)
      group.ready.resolve({ value, reused: true })
      group.card.abort()
    }
  }
  function all() {
    return [...persistent().values(), ...sessions.values()]
  }
  function revoke(id) {
    const value = all().find((row) => row.id === id)
    check(value)
    const { key } = value.record
    if (value.term === 'persistent') {
      const rows = new Map(persistent())
      rows.delete(key)
      write(rows)
      revoked.set(key, revision)
    } else sessions.delete(value.local)
    value.lifetime.abort()
  }
  function forget(chat) {
    check(hex(chat))
    chats.get(chat)?.abort()
    chats.delete(chat)
    for (const [key, value] of sessions) if (value.chat === chat) sessions.delete(key)
  }
  function stop() {
    for (const chat of chats.values()) chat.abort()
    chats.clear()
    sessions.clear()
    revoked.clear()
    completed.clear()
  }
  function mode(mode) {
    check(['app', 'step'].includes(mode))
    const next = { ...prefs, mode, generation: prefs.generation + 1 }
    // Invalidate saved grants even if removing the old file fails.
    save(preferences, JSON.stringify(next))
    prefs = next
    saved = new Map()
    store.clear()
  }
  return {
    scope,
    lookup,
    receipt,
    remember,
    current,
    begin,
    commit,
    revoke,
    forget,
    stop,
    mode,
    systemInput(value) {
      check(typeof value === 'boolean')
      const next = { ...prefs, systemInput: value }
      save(preferences, JSON.stringify(next))
      prefs = next
    },
    animation(value) {
      check(typeof value === 'boolean')
      if (prefs.animations === value) return
      // This preference never advances the grant generation or revokes a session.
      const next = { ...prefs, animations: value }
      save(preferences, JSON.stringify(next))
      prefs = next
    },
    get modeName() {
      return prefs.mode
    },
    snapshot() {
      return {
        mode: prefs.mode,
        animation: prefs.animations,
        systemInput: prefs.systemInput === true,
        grants: all().map(({ id, term, record: { name, bundle, revision } }) => ({
          id,
          term,
          name,
          bundle,
          revision,
        })),
      }
    },
  }
}
