import { createHmac, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { CuaMethod } from '@agnes/cua/protocol'
import type { Call, Principal } from '@agnes/cua-contract'
import { seal, unseal } from './evidence.js'
import type { DesktopRecord } from './record.js'

type Entry = {
  owner: Principal
  record: Omit<DesktopRecord, 'callSeq'>
}

// Only native results can create this mapping. Neither a UI slot nor a tool's
// serialized result can supply a generation, a business outcome or an action.
export function historyIndex(db: DatabaseSync, key: Buffer) {
  const derive = (...parts: string[]) =>
    createHmac('sha256', key)
      .update(JSON.stringify(['desktop-index', ...parts]))
      .digest()
  const address = (session: string, tool: string) => derive('call', session, tool).toString('hex')
  db.exec(`CREATE TABLE IF NOT EXISTS desktop_records (
    address TEXT PRIMARY KEY, chat TEXT NOT NULL, entry BLOB NOT NULL);
    CREATE INDEX IF NOT EXISTS desktop_records_chat ON desktop_records(chat);
    CREATE TABLE IF NOT EXISTS desktop_chats (chat TEXT PRIMARY KEY, subject BLOB NOT NULL)`)
  function decrypt<T>(id: string, value: Uint8Array): T {
    const data = unseal(derive('record'), id, value)
    try {
      return JSON.parse(data.toString())
    } finally {
      data.fill(0)
    }
  }
  function remember({ actor, session, profile, lane, generation }: Principal) {
    const owner = { actor, session, profile, lane, generation }
    const chat = derive('chat', profile, actor, session, lane, generation).toString('hex')
    db.prepare('INSERT OR IGNORE INTO desktop_chats VALUES (?,?)').run(
      chat,
      seal(derive('record'), chat, Buffer.from(JSON.stringify(owner))),
    )
    return { owner, chat }
  }
  function settle(call: Call, operationId: string, method: CuaMethod, dispatched?: boolean) {
    const { toolUseId } = call
    const { owner, chat } = remember(call)
    const id = address(call.session, toolUseId)
    const record: Entry['record'] = {
      toolUseId,
      operationId,
      ...(method === 'screenshot' ? {} : { actionId: operationId }),
      ref: randomUUID(),
      revision: 1,
      title: method,
      way:
        method === 'activate' || method === 'paste'
          ? 'focus'
          : method === 'show' || method.endsWith('Window')
            ? 'restore'
            : 'background',
      ...(method !== 'screenshot' && dispatched !== undefined && { dispatched }),
    }
    const entry = seal(derive('record'), id, Buffer.from(JSON.stringify({ owner, record })))
    db.prepare('INSERT OR IGNORE INTO desktop_records VALUES (?,?,?)').run(id, chat, entry)
  }
  function resolve(session: string, tool: string): Entry | undefined {
    const id = address(session, tool)
    const row = db.prepare('SELECT entry FROM desktop_records WHERE address=?').get(id)
    if (!row) return
    const entry = decrypt<Entry>(id, row.entry as Uint8Array)
    // Older sealed entries stored the display label. Recover only explicit dispatch facts.
    if ('outcome' in entry.record) {
      const { outcome, ...record } = entry.record
      if (record.actionId && (outcome === 'sent' || outcome === 'not_sent'))
        return { owner: entry.owner, record: { ...record, dispatched: outcome === 'sent' } }
      return { owner: entry.owner, record }
    }
    return entry
  }
  function chats() {
    return db
      .prepare('SELECT chat,subject FROM desktop_chats')
      .all()
      .map(({ chat, subject }) => ({
        owner: decrypt<Principal>(String(chat), subject as Uint8Array),
        forget() {
          db.prepare('DELETE FROM desktop_records WHERE chat=?').run(chat!)
          db.prepare('DELETE FROM desktop_chats WHERE chat=?').run(chat!)
        },
      }))
  }
  return { remember, settle, resolve, chats }
}
