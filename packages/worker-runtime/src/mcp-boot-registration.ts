import { FIRST_ATTEMPT_TIMEOUT_MS } from './mcp-attempt-budget.js'

export type McpBootRegistrationRow = Readonly<{
  serverId: string
  revision: string
  /** Worker-local identity of the Host mount. Remounting the same revision gets a different ID. */
  installation: number
  /** Milliseconds left at hello, or null if the first attempt settled. Never a receiver deadline. */
  remainingMs: number | null
}>

/** A point-in-time fact bound to the enclosing shared hello's link, generation and invitation. */
export type McpBootRegistration = Readonly<{
  snapshotRevision: string
  rows: readonly McpBootRegistrationRow[]
}>

export type McpBootConfirmRequest = Readonly<{
  mcpObservation: string
  mcpBootRegistration: McpBootRegistration
}>

/** Each sequence identifies a resourceStatus frame written before the reply, on the same link. */
export type McpBootConfirmReply = Readonly<{
  rows: readonly (McpBootRegistrationRow & Readonly<{ sequence: number }>)[]
}>

export function sameMcpBootInstallation(a: McpBootRegistrationRow, b: McpBootRegistrationRow): boolean {
  return a.serverId === b.serverId && a.revision === b.revision && a.installation === b.installation
}

function isRevision(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function isMcpBootRegistration(value: unknown): value is McpBootRegistration {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2) return false
  const { snapshotRevision, rows } = value as Partial<McpBootRegistration>
  if (!isRevision(snapshotRevision) || !Array.isArray(rows) || rows.length === 0) return false
  const servers = new Set<string>()
  const installations = new Set<number>()
  for (const item of rows) {
    if (!item || typeof item !== 'object' || Object.keys(item).length !== 4) return false
    const { serverId, revision, installation, remainingMs } = item as Partial<McpBootRegistrationRow>
    if (
      typeof serverId !== 'string' ||
      !/^[a-z][a-z0-9._-]{0,127}$/.test(serverId) ||
      !isRevision(revision) ||
      !isPositiveInteger(installation) ||
      (remainingMs !== null && (!isPositiveInteger(remainingMs) || remainingMs > FIRST_ATTEMPT_TIMEOUT_MS)) ||
      servers.has(serverId) ||
      installations.has(installation)
    )
      return false
    servers.add(serverId)
    installations.add(installation)
  }
  return true
}
