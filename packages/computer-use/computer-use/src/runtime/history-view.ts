import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { samePrincipal } from './history.js'
import { requireSafe as check, present } from './mac-files.js'
import { openMacHistory } from './mac-history.js'
import { ownerRef } from './mac-registry.js'
import { projectDesktopRecord } from './record.js'

type Scope = { home: string; profile: string; dataDir: string }
type Reader = ReturnType<typeof openMacHistory>
function localOwner({ home }: Scope) {
  const path = join(home, 'desktop-access.json')
  const file = lstatSync(path)
  check(file.isFile() && file.uid === process.getuid?.() && !(file.mode & 0o077) && file.size <= 1024)
  const { token, endpoint, protocol } = JSON.parse(readFileSync(path, 'utf8'))
  check(
    protocol === 4 &&
      /^[a-f0-9]{64}$/.test(token) &&
      endpoint.kind === 'macos-unix' &&
      /^\/tmp\/agh-control-[a-zA-Z0-9]{6}\/owner\.sock$/.test(endpoint.address),
  )
  return { token: token as string, path: endpoint.address as string }
}

// The desktop launcher serves the local principal only. Resolve the actual
// storage paths from the attached daemon scope. Never open a renderer path.
function ledger(scope: Scope) {
  const read = (...parts: string[]) =>
    new DatabaseSync(join(scope.dataDir, ...parts), { readOnly: true, allowExtension: false })
  const events = read('sessions.db')
  try {
    const owners = read('tables', '_40agnes_2fdaemon.db')
    function visible(session: string) {
      return (
        !!owners
          .prepare(
            "SELECT 1 FROM session_principal_ownership WHERE session_id=? AND principal_id='local' AND reservation_state='active'",
          )
          .get(session) && !!events.prepare('SELECT 1 FROM sessions WHERE session_key=?').get(session)
      )
    }
    // The loopback principal owns the session. Its Host actor is recorded by
    // Core (the principals-local seam may use a machine account name).
    function call(session: string, seq: number) {
      check(visible(session))
      const row = events
        .prepare(`SELECT id, json_extract(data,'$.toolUseId') tool, json_extract(actor,'$.id') actorId FROM events
        WHERE session_key=? AND seq=? AND type='tool/call' AND lane=? AND origin='model'
        AND json_extract(actor,'$.org')='local'
        AND json_extract(data,'$.name')='computer_use'
        AND NOT EXISTS (SELECT 1 FROM events duplicate WHERE duplicate.session_key=events.session_key
          AND duplicate.type='tool/call' AND duplicate.seq<>events.seq
          AND json_extract(duplicate.data,'$.toolUseId')=json_extract(events.data,'$.toolUseId'))`)
        .get(session, seq, Buffer.from('main'))
      check(
        row &&
          typeof row.tool === 'string' &&
          row.tool.length > 0 &&
          typeof row.actorId === 'string' &&
          row.actorId,
      )
      return { tool: row.tool, id: row.id, actor: row.actorId }
    }
    return {
      visible,
      call,
      close() {
        owners.close()
        events.close()
      },
    }
  } catch (error) {
    events.close()
    throw error
  }
}

function changed(scope: Scope, session: string) {
  const hash = createHash('sha256')
  const { token } = localOwner(scope)
  hash.update(token)
  for (const file of ['desktop-history.json', 'desktop-history-' + ownerRef(scope) + '.epoch']) {
    const path = join(scope.home, file)
    if (present(path)) {
      const info = lstatSync(path)
      check(info.isFile() && info.size <= 65536 && !(info.mode & 0o077))
      hash.update(readFileSync(path))
    }
  }
  return hash.update(session).digest('hex')
}

export function desktopHistoryRoute(scope: Scope, origin: string) {
  let store: Reader | undefined
  let db: ReturnType<typeof ledger> | undefined
  let closed = false
  function open() {
    check(
      !closed && scope.profile === 'local-dev' && present(join(scope.home, 'mac-history', 'history.sqlite')),
    )
    db ??= ledger(scope)
    const log = db
    store ??= openMacHistory(scope.home, (p) => p.profile === scope.profile && log.visible(p.session))
    return { history: store, log }
  }
  function sweep() {
    if (closed || !present(join(scope.home, 'mac-history', 'history.sqlite'))) return
    const { history, log } = open()
    history.purge()
    for (const chat of history.index.chats()) {
      const { owner } = chat
      if (owner.profile !== scope.profile) continue
      const deleted = !log.visible(owner.session)
      history.sweep(owner, deleted)
      if (!deleted) continue
      const { path, token } = localOwner(scope)
      const deletedChat = createHash('sha256')
        .update(JSON.stringify([ownerRef(scope), owner.session]))
        .digest('hex')
      const socket = createConnection({ path })
      socket.on('error', () => socket.destroy())
      socket.setTimeout(2000, () => socket.destroy())
      socket.on('data', (data) => {
        if (!closed && data.toString() === '1') chat.forget()
      })
      socket.write(JSON.stringify({ token, deletedChat }) + '\n')
    }
  }
  const watchers = new Set<() => void>()
  const timer = setInterval(() => {
    for (const notify of watchers) notify()
  }, 500).unref()
  const cleanup = setInterval(() => {
    try {
      sweep()
    } catch {
      console.warn('Desktop history cleanup unavailable')
    }
  }, 10000).unref()
  async function authenticate(req: IncomingMessage, res: ServerResponse) {
    const proof = req.headers['x-agh-view'],
      selection = req.headers['x-agh-selection']
    check(
      !closed &&
        req.method === 'POST' &&
        req.headers.origin === origin &&
        req.headers.host === new URL(origin).host &&
        req.headers['sec-fetch-site'] === 'same-origin' &&
        !req.headers['transfer-encoding'] &&
        Number(req.headers['content-length'] ?? 0) === 0 &&
        typeof proof === 'string' &&
        typeof selection === 'string' &&
        selection.length <= 256,
    )
    check(/^[0-9a-f-]{36}$/.test(proof))
    const { path, token } = localOwner(scope)
    const client = createConnection({ path })
    res.once('close', () => client.destroy())
    const line = await new Promise<string>((resolve, reject) => {
      let data = ''
      client.on('error', () => client.destroy())
      client.once('close', () => reject(Error('Unavailable')))
      client.setTimeout(5000, () => client.destroy())
      client.on('data', (chunk) => {
        data += chunk
        if (data.length > 4096) client.destroy()
        else if (data.endsWith('\n')) resolve(data)
      })
      client.write(JSON.stringify({ token, viewer: proof, selection }) + '\n')
    })
    client.setTimeout(0)
    const { session, until } = JSON.parse(line)
    check(
      typeof session === 'string' &&
        session &&
        Number.isSafeInteger(until) &&
        until > Date.now() &&
        !client.destroyed,
    )
    return { session: session as string, selection, until: until as number, client }
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.url !== '/api/desktop-evidence') return false
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    const abort = new AbortController()
    res.once('close', () => abort.abort())
    try {
      const { session, selection, until, client } = await authenticate(req, res)
      const { history, log } = open()
      const version = changed(scope, session)
      const live = () =>
        !closed &&
        !client.destroyed &&
        !res.destroyed &&
        log.visible(session) &&
        changed(scope, session) === version
      check(live())
      if (selection === 'watch') {
        check(watchers.size < 16)
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.write('ready\n')
        const notify = () => {
          try {
            if (live()) return
          } catch {}
          watchers.delete(notify)
          res.end()
        }
        client.once('close', notify)
        watchers.add(notify)
        res.once('close', () => watchers.delete(notify))
        return true
      }
      const [number, ref, phase, variant, mode, ...rest] = selection.split('/')
      const seq = Number(number)
      check(Number.isSafeInteger(seq) && seq > 0 && String(seq) === number && !rest.length)
      const { tool, id, actor } = log.call(session, seq)
      const entry = history.index.resolve(session, tool)
      check(
        entry &&
          entry.owner.session === session &&
          entry.owner.lane === 'main' &&
          entry.owner.actor === actor &&
          entry.owner.profile === scope.profile &&
          entry.record.toolUseId === tool,
      )
      const current = () => {
        check(live() && Date.now() < until)
        const call = log.call(session, seq)
        const latest = history.index.resolve(session, tool)
        check(
          call.id === id &&
            call.actor === actor &&
            call.tool === tool &&
            latest &&
            samePrincipal(latest.owner, entry.owner),
        )
        return { ...latest.record, callSeq: seq }
      }
      const projection = await projectDesktopRecord(history, entry.owner, tool, current)
      current()
      if (selection === number) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(projection))
      } else {
        check(
          ref === entry.record.ref &&
            (phase === 'observation' || phase === 'before' || phase === 'after') &&
            (variant === 'thumb' || variant === 'detail') &&
            (mode === '0' || mode === '1'),
        )
        const result = await projection.read({ phase, variant, markers: mode === '1' }, abort.signal)
        try {
          current()
          check(Date.parse(result.expiresAt) > Date.now())
          if (result.markers) res.setHeader('X-AGH-Regions', result.markers)
          res.writeHead(200, { 'Content-Type': result.mime, 'X-AGH-Expires': result.expiresAt })
          res.end(Buffer.from(result.bytes))
        } finally {
          result.bytes.fill(0)
        }
      }
    } catch {
      if (!res.headersSent) res.writeHead(404)
      res.end()
    }
    return true
  }
  return {
    handle,
    sweep,
    close() {
      closed = true
      clearInterval(timer)
      clearInterval(cleanup)
      for (const notify of watchers) notify()
      store?.close()
      db?.close()
    },
  }
}
