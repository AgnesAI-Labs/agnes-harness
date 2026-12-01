export const DEFAULT_MHS_SITE_URL = 'https://agh.agnes-ai.cn'

const LOOPBACK_NAMES = ['127.0.0.1', 'localhost', '[::1]']

function privateIpv4Host(hostname: string): boolean {
  const parts = hostname.split('.')
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false
  const [first, second] = parts.map(Number)
  return (
    first === 10 ||
    (first === 192 && second === 168) ||
    (first === 172 && second !== undefined && second >= 16 && second <= 31)
  )
}

function explicitHost(hostname: string): boolean {
  if (!hostname || hostname.length > 253) return false
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return /^[a-f0-9:]+$/iu.test(hostname.slice(1, -1))
  }
  const ipv4 = hostname.split('.')
  if (ipv4.length === 4 && ipv4.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return true
  const labels = hostname.split('.')
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(label))) return false
  return !/^\d+$/u.test(labels.at(-1) ?? '')
}

function exactMhsOrigin(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return undefined
  }
  if (parsed.username || parsed.password || !explicitHost(parsed.hostname)) return undefined
  if (parsed.protocol === 'https:') return parsed.origin
  if (
    parsed.protocol === 'http:' &&
    (LOOPBACK_NAMES.includes(parsed.hostname) || privateIpv4Host(parsed.hostname))
  )
    return parsed.origin
  return undefined
}

function runtimeMhsSiteUrl(): string | undefined {
  if (typeof document === 'undefined') return undefined
  const raw = document.querySelector<HTMLMetaElement>('meta#agnes-config')?.dataset.mhsSite?.trim()
  if (!raw || raw === '__AGNES_MHS_SITE_URL__') return undefined
  return exactMhsOrigin(raw)
}

/** Resolve the MHS external site URL for the active UI locale. */
export function resolveMhsSiteUrl(locale: string, configured?: string): string {
  const base = exactMhsOrigin(configured) ?? runtimeMhsSiteUrl() ?? DEFAULT_MHS_SITE_URL
  return locale === 'zh-CN' ? `${base}/` : `${base}/en/`
}
