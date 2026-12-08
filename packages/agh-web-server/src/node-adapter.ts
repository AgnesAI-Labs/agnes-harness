import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebAuthVerifier, WebRouteContext } from './types'
import type { WebServerRegistry } from './registry'

function hasHeader(res: ServerResponse, name: string): boolean {
  return typeof res.hasHeader === 'function' ? res.hasHeader(name) : res.getHeader(name) !== undefined
}

function sendText(res: ServerResponse, status: number, text: string): void {
  if (res.headersSent) {
    res.end()
    return
  }
  res.statusCode = status
  res.setHeader('content-type', 'text/plain; charset=utf-8')
  if (!hasHeader(res, 'cache-control')) res.setHeader('cache-control', 'no-store')
  res.end(text)
}

function sendError(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    res.destroy(error instanceof Error ? error : undefined)
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  res.statusCode = 500
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify({ error: 'internal_server_error', message }))
}

async function writeWebResponse(res: ServerResponse, response: Response, headOnly: boolean): Promise<void> {
  res.statusCode = response.status
  const setCookies = typeof (response.headers as any).getSetCookie === 'function'
    ? (response.headers as any).getSetCookie()
    : []
  for (const [key, value] of response.headers) {
    if (key.toLowerCase() === 'set-cookie' && setCookies.length) continue
    try {
      res.setHeader(key, value)
    } catch {
      // ignore invalid web response headers
    }
  }
  if (setCookies.length) res.setHeader('set-cookie', setCookies)
  if (!hasHeader(res, 'cache-control')) res.setHeader('cache-control', 'no-store')
  if (headOnly || response.body == null) {
    if (response.body) void response.body.cancel().catch(() => {})
    res.end()
    return
  }
  const stream = Readable.fromWeb(response.body as any)
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      res.off('close', onClose)
      stream.off('error', onError)
      stream.off('end', onEnd)
    }
    const onClose = () => {
      cleanup()
      stream.destroy()
      resolve()
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    const onEnd = () => {
      cleanup()
      resolve()
    }
    res.once('close', onClose)
    stream.once('error', onError)
    stream.once('end', onEnd)
    stream.pipe(res)
  })
}

export async function dispatchNodeRequest(
  registry: WebServerRegistry,
  req: IncomingMessage,
  res: ServerResponse,
  authVerifier: WebAuthVerifier,
  cacheControl: string,
): Promise<void> {
  let url: URL
  try {
    url = new URL(req.url ?? '/', 'http://agh.local')
  } catch {
    sendText(res, 400, 'Bad Request')
    return
  }
  const route = registry.match(url.pathname)
  if (!route) {
    sendText(res, 404, 'Not Found')
    return
  }
  if (!hasHeader(res, 'cache-control')) res.setHeader('cache-control', cacheControl)
  if (route.auth === 'required') {
    let allowed = false
    try {
      allowed = await authVerifier(req, url)
    } catch {
      allowed = false
    }
    if (!allowed) {
      sendText(res, 401, 'Unauthorized')
      return
    }
  }
  if (route.methods && !route.methods.includes((req.method ?? 'GET').toUpperCase())) {
    res.setHeader('allow', route.methods.join(', '))
    sendText(res, 405, 'Method Not Allowed')
    return
  }
  const ctx: WebRouteContext = {
    req,
    res,
    url,
    pathname: url.pathname,
    query: url.searchParams,
    route,
  }
  if (route.resource) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD')
      sendText(res, 405, 'Method Not Allowed')
      return
    }
    try {
      const response = await route.resource(req, ctx)
      await writeWebResponse(res, response, req.method === 'HEAD')
    } catch (error) {
      sendError(res, error)
    }
    return
  }
  if (!route.handler) {
    sendText(res, 500, 'Route has no handler')
    return
  }
  try {
    await route.handler(req, res, ctx)
  } catch (error) {
    sendError(res, error)
  }
}
