import { usageFailure } from './usage-journal.js'
export interface UsageStorageAccount {
  readonly used: number
  replace(bytes: number): void
  reserve(bytes: number, control?: boolean): void
  release(bytes: number): void
  quarantine(): void
}
export interface UsageStorageBudget {
  readonly quota: number
  readonly used: number
  account(name: string): UsageStorageAccount
}
/** One home/channel reservation authority, including derived and temporary bytes. */
export function createUsageStorageBudget(quota = 256 * 1024 * 1024): UsageStorageBudget {
  if (!Number.isSafeInteger(quota) || quota < 16 * 1024 * 1024 || quota > 1024 * 1024 * 1024)
    throw usageFailure('usageQuotaInvalid')
  const accounts = new Map<string, { bytes: number; unknown: boolean; port: UsageStorageAccount }>()
  let used = 0
  return {
    quota,
    get used() {
      return used
    },
    account(name) {
      const existing = accounts.get(name)
      if (existing) return existing.port
      if (accounts.size >= 16) throw usageFailure('usageBudgetAccountsExceeded')
      const state = { bytes: 0, unknown: false, port: undefined as unknown as UsageStorageAccount }
      const replace = (bytes: number) => {
        if (!Number.isSafeInteger(bytes) || bytes < 0) throw usageFailure('usageAccountingInvalid')
        used += bytes - state.bytes
        state.bytes = bytes
        state.unknown = false
      }
      state.port = {
        get used() {
          return state.bytes
        },
        replace,
        reserve(bytes, control = false) {
          if (!Number.isSafeInteger(bytes) || bytes < 0) throw usageFailure('usageAccountingInvalid')
          if (
            [...accounts.values()].some((value) => value.unknown) ||
            used + bytes > quota - (control ? 0 : 1024 * 1024)
          )
            throw usageFailure('storageBlocked')
          replace(state.bytes + bytes)
        },
        release(bytes) {
          if (!state.unknown) replace(state.bytes - bytes)
        },
        quarantine() {
          state.unknown = true
        },
      }
      accounts.set(name, state)
      return state.port
    },
  }
}
