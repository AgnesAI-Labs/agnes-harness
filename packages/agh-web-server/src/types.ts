import type { IncomingMessage, ServerResponse } from 'node:http'

export type WebRouteKind = 'exact' | 'prefix'
export type WebRouteAuth = 'required' | 'none'

export interface WebRouteContext {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  pathname: string
  query: URLSearchParams
  route: WebRegisteredRoute
}

export type WebRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: WebRouteContext,
) => void | Promise<void>

export type WebRouteResource = (
  req: IncomingMessage,
  ctx: WebRouteContext,
) => Response | Promise<Response>

export interface WebRouteOptions {
  kind: WebRouteKind
  path: string
  auth?: WebRouteAuth
  methods?: string[]
  handler?: WebRouteHandler
  resource?: WebRouteResource
}

export interface WebRegisteredRoute extends WebRouteOptions {
  auth: WebRouteAuth
  path: string
  seq: number
  dispose: () => void
}

export type WebAuthVerifier = (
  req: IncomingMessage,
  url: URL,
) => boolean | Promise<boolean>

export interface WebServerServiceOptions {
  server?: import('node:http').Server
  host?: string
  port?: number
  cacheControl?: string
  authVerifier?: WebAuthVerifier
}
