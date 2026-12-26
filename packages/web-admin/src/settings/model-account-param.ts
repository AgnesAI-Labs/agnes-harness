import { preserveRouteParams } from '@agnes/web-ui'

export function readModelAccountParam(): string | undefined {
  if (typeof window === 'undefined') return undefined
  const value = new URL(window.location.href).searchParams.get('account')?.trim()
  return value || undefined
}

export function syncModelAccountParam(accountId: string | undefined): void {
  if (typeof window === 'undefined') return
  try {
    const url = new URL(window.location.href)
    const current = url.searchParams.get('account') ?? undefined
    if (current === accountId) return
    if (accountId) url.searchParams.set('account', accountId)
    else url.searchParams.delete('account')
    history.replaceState(history.state, '', preserveRouteParams(url))
  } catch {
    // Ignore history restrictions in non-standard environments.
  }
}
