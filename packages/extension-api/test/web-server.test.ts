import { describe, expect, it } from 'vitest'
import {
  createWebServerPort,
  normalizeWebServerRoute,
  routeMatchesPath,
  WebServerRouteError,
} from '../src/web-server.js'

describe('web server routes', () => {
  it('normalizes a route and defaults to an authenticated exact route', () => {
    const handler = () => {}
    expect(normalizeWebServerRoute({ path: '/uumit-remote/', handler })).toEqual({
      kind: 'exact',
      path: '/uumit-remote',
      auth: 'authenticated',
      handler,
    })
  })

  it('refuses a route without a leading slash, a handler, or with a query', () => {
    const handler = () => {}
    expect(() => normalizeWebServerRoute({ path: 'uumit', handler })).toThrow(WebServerRouteError)
    expect(() => normalizeWebServerRoute({ path: '/uumit', handler: 1 as never })).toThrow(WebServerRouteError)
    expect(() => normalizeWebServerRoute({ path: '/uumit?x=1', handler })).toThrow(WebServerRouteError)
  })

  it('matches a prefix route on segment boundaries only', () => {
    const route = { kind: 'prefix' as const, path: '/uumit-remote' }
    expect(routeMatchesPath(route, '/uumit-remote')).toBe(true)
    expect(routeMatchesPath(route, '/uumit-remote/api/pair')).toBe(true)
    expect(routeMatchesPath(route, '/uumit-remote-other')).toBe(false)
    expect(routeMatchesPath({ kind: 'exact', path: '/uumit-remote' }, '/uumit-remote/api')).toBe(false)
  })

  it('rejects a duplicate path and releases the route with its disposer', () => {
    const port = createWebServerPort({ serve: false })
    const dispose = port.register({ path: '/uumit-remote', handler: () => {} })
    expect(() => port.register({ path: '/uumit-remote', handler: () => {} })).toThrow(/already registered/)
    expect(port.routes).toHaveLength(1)
    dispose()
    dispose()
    expect(port.routes).toHaveLength(0)
  })

  it('answers a real request and reports its loopback origin', async () => {
    const port = createWebServerPort()
    try {
      port.register({
        kind: 'prefix',
        path: '/uumit-remote',
        auth: 'anonymous',
        handler: (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('paired')
        },
      })
      const origin = await waitForOrigin(port)
      expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      const ok = await fetch(`${origin}/uumit-remote/api/status`)
      expect(ok.status).toBe(200)
      expect(await ok.text()).toBe('paired')
      const missing = await fetch(`${origin}/elsewhere`)
      expect(missing.status).toBe(404)
    } finally {
      await port.close()
    }
  })

  it('turns a throwing handler into a 500 instead of an unhandled rejection', async () => {
    const warnings: string[] = []
    const port = createWebServerPort({ log: { warn: (message) => warnings.push(message) } })
    try {
      port.register({
        path: '/boom',
        handler: () => {
          throw new Error('handler exploded')
        },
      })
      const origin = await waitForOrigin(port)
      const response = await fetch(`${origin}/boom`)
      expect(response.status).toBe(500)
      expect(await response.text()).toBe('internal error')
      expect(warnings).toEqual(['web server route /boom failed: handler exploded'])
    } finally {
      await port.close()
    }
  })
})

async function waitForOrigin(port: ReturnType<typeof createWebServerPort>): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const origin = port.getOrigin()
    if (origin) return origin
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('web server did not start listening')
}
