import { join } from 'node:path'
import type { StorageAdapter } from '@agnes/core'
import {
  definePersistenceProvider,
  PERSISTENCE_EFFECT,
  type PersistenceProvider,
  type PersistenceSessionStore,
} from '@agnes/extension-api'
import { RELEASE_DEFAULTS } from '@agnes/package-manager'
import { sqliteHistoryReadStamps } from './storage-history-stamp.js'
import { createSqliteStorage, type TableStore } from './storage-sqlite.js'

/**
 * Official SQLite provider. Its ledger, metadata, child-control and recovery resources are
 * exposed through the same public capability ports as every other provider.
 */
export const sqlitePersistenceProvider: PersistenceProvider = definePersistenceProvider({
  id: RELEASE_DEFAULTS.persistenceProvider,
  version: '1.0.0',
  state: { effect: PERSISTENCE_EFFECT },
  capabilities: {
    ledger: true,
    metadata: true,
    childControl: true,
    reclaim: true,
    integrity: true,
    sqlite: true,
  },
  open(options) {
    options.signal?.throwIfAborted()
    const storage = createSqliteStorage({
      file: join(options.dataDir, 'sessions.db'),
      tablesDir: join(options.dataDir, 'tables'),
      ...(options.clock ? { clock: options.clock } : {}),
    })
    const { historyReadStamp, ...childControl } = storage
    const store = {
      contextV2: storage.contextV2,
      open: storage.open,
      commit: (key, tx) => storage.commit(key, tx as Parameters<StorageAdapter['commit']>[1]),
      renew: storage.renew,
      release: storage.release,
      scan: storage.scan,
      scanLean: storage.scanLean,
      registers: storage.registers,
      scanIntegrity: storage.scanIntegrity,
      readIntegrityFailure: storage.readIntegrityFailure,
      writeIntegrityFailure: storage.writeIntegrityFailure,
      readVerifiedHead: storage.readVerifiedHead,
      writeVerifiedHead: storage.writeVerifiedHead,
      deleteVerifiedHead: storage.deleteVerifiedHead,
      integrityDigestAt: storage.integrityDigestAt,
      ...(storage.ledgerStats ? { ledgerStats: storage.ledgerStats } : {}),
      createChild: storage.createChild,
      discardNewSession: storage.discardNewSession,
      close: storage.close,
      childControl,
      reclaim: storage.crashReclaim,
      sqlite: { dialect: 'sqlite', tables: storage.tables },
      metadata: sqliteMetadata(storage.tables),
    } satisfies PersistenceSessionStore & Pick<StorageAdapter, 'contextV2'>
    if (historyReadStamp) sqliteHistoryReadStamps.set(store, historyReadStamp.bind(storage))
    return store
  },
})

export function sqliteMetadata(
  tables: (owner: string) => TableStore,
): import('@agnes/extension-api').PersistenceMetadataPort {
  return {
    namespace(owner, name) {
      const table = tables(`metadata:${owner}`).table('persistence_kv')
      const namespaceKey = JSON.stringify(name)
      table.exec(
        'CREATE TABLE IF NOT EXISTS persistence_kv (namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (namespace, key))',
      )
      return {
        get(key) {
          const row = table.get<{ value: string }>(
            'SELECT value FROM persistence_kv WHERE namespace = ? AND key = ?',
            [namespaceKey, JSON.stringify(key)],
          )
          return row ? JSON.parse(row.value) : undefined
        },
        set(key, value) {
          const json = JSON.stringify(value)
          if (json === undefined) throw new TypeError('metadata value must be JSON serializable')
          table.run(
            'INSERT INTO persistence_kv (namespace, key, value) VALUES (?, ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value',
            [namespaceKey, JSON.stringify(key), json],
          )
        },
        delete(key) {
          table.run('DELETE FROM persistence_kv WHERE namespace = ? AND key = ?', [
            namespaceKey,
            JSON.stringify(key),
          ])
        },
        entries() {
          return table
            .all<{ key: string; value: string }>(
              'SELECT key, value FROM persistence_kv WHERE namespace = ? ORDER BY key',
              [namespaceKey],
            )
            .map((row) => ({ key: JSON.parse(row.key) as string, value: JSON.parse(row.value) }))
        },
        transaction(fn) {
          return table.transaction(() => {
            const result = fn()
            if (result && typeof (result as { then?: unknown }).then === 'function')
              throw new TypeError('metadata transaction callback must be synchronous')
            return result
          })
        },
      }
    },
  }
}
