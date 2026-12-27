import type { StorageAdapter } from '@agnes/core'

// Only the built-in SQLite factory and its Host lifecycle wrappers register identities here.
export const sqliteHistoryReadStamps = new WeakMap<object, NonNullable<StorageAdapter['historyReadStamp']>>()
