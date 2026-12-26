import type { IncomingMessage, ServerResponse } from 'node:http'

export const MERMAID_PREVIEW_PATH = '/__agnes/mermaid-preview'

export function mermaidPreviewFrame(): { body: string; csp: string } {
  return {
    csp: "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'none'; font-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'; sandbox allow-scripts",
    body: '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body><div id="mermaid-staging"></div><script src="/vendor/mermaid-preview.js"></script></body></html>',
  }
}

export function serveMermaidPreview(request: IncomingMessage, response: ServerResponse): boolean {
  if (new URL(request.url ?? '/', 'http://127.0.0.1').pathname !== MERMAID_PREVIEW_PATH) return false
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405).end()
    return true
  }
  const frame = mermaidPreviewFrame()
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': frame.csp,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(request.method === 'HEAD' ? undefined : frame.body)
  return true
}
