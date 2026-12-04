const readers = new WeakMap<object, (sessionKey: string) => boolean>()

/**
 * The public kernel is sometimes a facade over the assembled Kernel. Both expose the same options
 * object, so a worker binding the facade and a turn reading the assembled kernel share one fact.
 */
function scopeKey(kernel: object): object {
  const options = (kernel as { readonly o?: object }).o
  return options ?? kernel
}

/**
 * The session worker reports whether its mounted MCP rows can publish. The kernel options object is
 * the key, so two hosts in one process do not share the fact, and a host with no rows reports none.
 * Rows are the worker's resource snapshot: every session on that kernel sees the same mount.
 */
export function bindMcpCatalogScope(kernel: object, read: (sessionKey: string) => boolean): void {
  readers.set(scopeKey(kernel), read)
}

/** Live mount fact for one session. False until the worker binds a reader, including during boot. */
export function readMcpCatalogScope(kernel: object, sessionKey: string): boolean {
  return readers.get(scopeKey(kernel))?.(sessionKey) === true
}
