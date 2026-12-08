import type { WebRegisteredRoute, WebRouteOptions } from './types'

function normalizePath(path: string): string {
  if (typeof path !== 'string' || path.length === 0) {
    throw new TypeError('webServer.register: path must be a non-empty string')
  }
  if (!path.startsWith('/')) {
    throw new TypeError('webServer.register: path must start with slash')
  }
  const withoutHash = path.split('#')[0]
  const withoutQuery = withoutHash.split('?')[0]
  if (withoutQuery.length > 1 && withoutQuery.endsWith('/')) {
    return withoutQuery.replace(/\/+$/, '') || '/'
  }
  return withoutQuery
}

export class WebServerRegistry {
  private nextSeq = 0
  private readonly exact = new Map<string, WebRegisteredRoute>()
  private prefixes: WebRegisteredRoute[] = []

  register(options: WebRouteOptions): () => void {
    if (!options || (options.kind !== 'exact' && options.kind !== 'prefix')) {
      throw new TypeError('webServer.register: kind must be exact or prefix')
    }
    if (!options.handler && !options.resource) {
      throw new TypeError('webServer.register: handler or resource is required')
    }
    if (options.handler && options.resource) {
      throw new TypeError('webServer.register: handler and resource are mutually exclusive')
    }
    const path = normalizePath(options.path)
    const route: WebRegisteredRoute = {
      kind: options.kind,
      path,
      auth: options.auth ?? 'required',
      methods: options.methods?.map((method) => method.toUpperCase()),
      handler: options.handler,
      resource: options.resource,
      seq: ++this.nextSeq,
      dispose: () => {},
    }
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      this.remove(route)
    }
    route.dispose = dispose
    if (route.kind === 'exact') {
      const previous = this.exact.get(route.path)
      if (previous && previous !== route) previous.dispose()
      this.exact.set(route.path, route)
    } else {
      const previous = this.prefixes.find((item) => item.path === route.path)
      if (previous) previous.dispose()
      this.prefixes.push(route)
      this.prefixes.sort((a, b) => b.path.length - a.path.length || a.seq - b.seq)
    }
    return dispose
  }

  match(pathname: string): WebRegisteredRoute | undefined {
    const exact = this.exact.get(pathname)
    if (exact) return exact
    for (const route of this.prefixes) {
      if (route.path === '/' || pathname === route.path || pathname.startsWith(route.path + '/')) {
        return route
      }
    }
    return undefined
  }

  clear(): void {
    for (const route of [...this.exact.values()]) route.dispose()
    for (const route of [...this.prefixes]) route.dispose()
    this.exact.clear()
    this.prefixes = []
  }

  private remove(route: WebRegisteredRoute): void {
    if (route.kind === 'exact') {
      if (this.exact.get(route.path) === route) this.exact.delete(route.path)
      return
    }
    const index = this.prefixes.indexOf(route)
    if (index >= 0) this.prefixes.splice(index, 1)
  }
}
