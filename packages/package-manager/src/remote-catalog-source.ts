import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deploymentFetch } from '@agnes/system-node/deployment-network'

const MAX_JSON_BYTES = 1024 * 1024
/** The published Skill list carries every entry's body, so it is larger than a catalog document. */
const MAX_SKILL_FEED_BYTES = 4 * 1024 * 1024
const SKILL_FEED_TIMEOUT_MS = 30_000
const FETCH_TIMEOUT_MS = 10_000

/**
 * Base address for the online MCP market and skill catalog. An explicitly blank value disables
 * every reader that uses it.
 */
export const REMOTE_CATALOG_BASE_ENV = 'AGNES_REMOTE_CATALOG_BASE'

/**
 * Default production origin serving published `servers.json`, `skills-manifest.json` and
 * `skills-data-zips/<id>.zip`. Override via `AGNES_REMOTE_CATALOG_BASE` (including `file:` mirrors).
 */
export const DEFAULT_REMOTE_CATALOG_BASE = 'https://agnescode.agnes-ai.com'

type CatalogTarget = Readonly<{ kind: 'http'; url: string } | { kind: 'file'; path: string }>

function invalidBase(baseUrl: string): never {
  throw new Error(`remote catalog base is not an http(s) or file: location: ${baseUrl}`)
}

/** A base naming a `.json` file is the document itself; anything else is a directory. */
function catalogTarget(filename: string, baseUrl: string): CatalogTarget {
  const base = baseUrl.trim()
  if (base.startsWith('file:')) {
    const path = base.startsWith('file://') ? fileURLToPath(base) : base.slice('file:'.length)
    if (path === '') return invalidBase(baseUrl)
    return { kind: 'file', path: path.endsWith('.json') ? path : join(path, filename) }
  }
  let url: URL
  try {
    url = new URL(base)
  } catch {
    return invalidBase(baseUrl)
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password)
    return invalidBase(baseUrl)
  if (url.pathname.endsWith('.json')) return { kind: 'http', url: url.href }
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`
  return { kind: 'http', url: new URL(filename, url).href }
}

function parseDocument(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('remote catalog is not JSON')
  }
}

async function readBody(body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, limit = MAX_JSON_BYTES) {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of body) {
    size += chunk.length
    if (size > limit) throw new Error('remote catalog is too large')
    chunks.push(chunk)
  }
  return parseDocument(new TextDecoder().decode(Buffer.concat(chunks)))
}

async function readRemote(
  url: string,
  fetcher: typeof globalThis.fetch,
  signal: AbortSignal,
  limit = MAX_JSON_BYTES,
  timeout = FETCH_TIMEOUT_MS,
) {
  const response = await fetcher(url, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
  })
  if (!response.ok || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new Error('remote catalog response is unavailable or too large')
  }
  return readBody(response.body ?? [], limit)
}

async function readLocal(path: string, signal: AbortSignal, limit = MAX_JSON_BYTES) {
  const info = await stat(path)
  if (!info.isFile()) throw new Error(`remote catalog base is not a file: ${path}`)
  if (info.size > limit) throw new Error('remote catalog is too large')
  return readBody(createReadStream(path, { signal }), limit)
}

/**
 * Base address shared by the MCP market and the skill catalog, in precedence order: explicit
 * argument, `AGNES_REMOTE_CATALOG_BASE`, then the production default. An explicit blank disables
 * remote readers.
 */
export function remoteCatalogBase(explicit: string | undefined): string {
  if (explicit !== undefined) return explicit.trim()
  const ambient = process.env[REMOTE_CATALOG_BASE_ENV]
  return ambient === undefined ? DEFAULT_REMOTE_CATALOG_BASE : ambient.trim()
}

/** The published MCP market (`servers.json`) for the resolved base. */
export function marketplaceMcpDocument(
  base = remoteCatalogBase(undefined),
  fetcher: typeof globalThis.fetch = deploymentFetch,
): ((signal: AbortSignal) => Promise<unknown>) | undefined {
  if (base.trim() === '') return undefined
  try {
    const target = catalogTarget('servers.json', base)
    return (signal) =>
      target.kind === 'http' ? readRemote(target.url, fetcher, signal) : readLocal(target.path, signal)
  } catch {
    return undefined
  }
}

/** The published Skill list (`skills-manifest.json`) for the resolved base. */
export function marketplaceSkillDocument(
  base = remoteCatalogBase(undefined),
  fetcher: typeof globalThis.fetch = deploymentFetch,
): ((signal: AbortSignal) => Promise<unknown>) | undefined {
  const trimmed = base.trim()
  if (trimmed === '') return undefined
  try {
    if (/^https?:/i.test(trimmed)) {
      const url = new URL(trimmed)
      if (url.search || url.hash) throw new Error('Skill feed base must not contain query or fragment')
    }
    const target = catalogTarget('skills-manifest.json', trimmed)
    return (signal) =>
      target.kind === 'http'
        ? readRemote(target.url, fetcher, signal, MAX_SKILL_FEED_BYTES, SKILL_FEED_TIMEOUT_MS)
        : readLocal(target.path, signal, MAX_SKILL_FEED_BYTES)
  } catch {
    return undefined
  }
}
