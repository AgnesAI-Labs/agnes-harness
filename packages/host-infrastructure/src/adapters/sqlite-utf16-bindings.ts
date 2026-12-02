import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'

// node:sqlite binds JS strings through UTF-8. SQLite substitutes U+FFFD for these two
// scalars when converting a binding to UTF-16. Binding the database-endian code units
// and casting to TEXT preserves session keys, cost origins, and hashed event payloads.
const needsNativeText = (value: unknown) => typeof value === 'string' && /[\uFFFE\uFFFF]/u.test(value)

// Internal ledger SQL uses anonymous positional bindings. Leave quoted schema literals,
// identifiers and comments alone when locating their slots.
const tokens = /'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/|\?/g

export function preserveLedgerText(db: DatabaseSync) {
  const encoding = db.prepare('PRAGMA encoding').get()?.encoding
  if (encoding !== 'UTF-16le' && encoding !== 'UTF-16be') return
  const prepare = db.prepare.bind(db)
  db.prepare = (sql) => {
    const original = prepare(sql)
    if (!sql.includes('?')) return original
    // A particular ledger statement generally uses the same string slots on every call.
    // Retain only its last variant so unusual payloads never grow the prepared-plan cache.
    let last: { sql: string; statement: StatementSync } | undefined
    const methods = ['get', 'all', 'run', 'iterate'] as const
    for (const method of methods) {
      const ordinary = original[method].bind(original)
      Object.defineProperty(original, method, {
        value(...params: SQLInputValue[]) {
          if (!params.some(needsNativeText)) return Reflect.apply(ordinary, original, params)
          let index = 0
          const textSql = sql.replace(tokens, (token) =>
            token === '?' && needsNativeText(params[index++]) ? 'CAST(? AS TEXT)' : token,
          )
          if (last?.sql !== textSql) last = { sql: textSql, statement: prepare(textSql) }
          const { statement } = last
          const values = params.map((value) => {
            if (typeof value !== 'string' || !needsNativeText(value)) return value
            const bytes = Buffer.from(value, 'utf16le')
            return encoding === 'UTF-16be' ? bytes.swap16() : bytes
          })
          return Reflect.apply(statement[method], statement, values)
        },
      })
    }
    return original
  }
}
