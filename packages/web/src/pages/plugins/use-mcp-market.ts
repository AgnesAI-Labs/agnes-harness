import { ResourceAdminApi, resourceAdminError } from '@agnes/resource-control-web/api'
import { CredentialsApi } from '@agnes/resource-control-web/credentials-api'
import type {
  McpMarketEntry,
  McpMarketSnapshot,
  McpServerDescriptor,
  ResourceAdminContext,
} from '@agnes/resource-control-web/types'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { mcpDefinitionOf, requiredMcpFields } from './mcp-market-logic.js'

const POLL_DELAYS = [150, 300, 500, 800, 1200, 1600, 2000]
const ENABLE_POLL_DELAYS = [250, 500, 1000, 2000, 4000, 5000]

async function waitForOperation(
  api: ResourceAdminApi,
  operationId: string,
  delays: readonly number[] = POLL_DELAYS,
  maxAttempts = 25,
): Promise<void> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const op = await api.operation(operationId)
    if (op.state === 'succeeded') return
    if (op.state === 'failed' || op.state === 'cancelled') {
      throw new Error(op.lastSafeError?.message || op.lastSafeError?.code || 'Operation failed')
    }
    const delay = delays[Math.min(attempt, delays.length - 1)] ?? 2000
    await new Promise((resolve) => setTimeout(resolve, delay))
  }
  throw new Error('Operation timed out')
}

export type McpMarketState = Readonly<{
  entries: readonly McpMarketEntry[]
  marketStatus: McpMarketSnapshot['status']
  servers: readonly McpServerDescriptor[]
  context?: ResourceAdminContext
  loading: boolean
  busyId?: string | undefined
}>

/** Loads the published MCP market alongside installed MCP servers and provides install/toggle/remove flows. */
export function useMcpMarket(enabled: boolean) {
  const [state, setState] = useState<McpMarketState>({
    entries: [],
    marketStatus: 'empty',
    servers: [],
    loading: false,
  })
  const activeRef = useRef(true)

  const load = useCallback(async (retry = false) => {
    setState((current) => ({ ...current, loading: true }))
    const [marketResult, contextResult] = await Promise.allSettled([
      ResourceAdminApi.mcpMarket({ retry }),
      ResourceAdminApi.context(),
    ])
    let servers: McpServerDescriptor[] = []
    let context: ResourceAdminContext | undefined
    if (contextResult.status === 'fulfilled') {
      context = contextResult.value
      try {
        const api = new ResourceAdminApi(context)
        let page = await api.mcp()
        servers = [...page.items]
        for (let cursor = page.nextCursor; cursor; ) {
          page = await api.mcp(cursor)
          servers.push(...page.items)
          cursor = page.nextCursor
        }
      } catch {
        // Keep market readable even if MCP server inventory read fails.
      }
    }
    if (!activeRef.current) return
    setState((current) => ({
      entries: marketResult.status === 'fulfilled' ? marketResult.value.entries : current.entries,
      marketStatus: marketResult.status === 'fulfilled' ? marketResult.value.status : 'failed',
      servers: context ? servers : current.servers,
      ...(context ? { context } : current.context ? { context: current.context } : {}),
      loading: false,
    }))
  }, [])

  useEffect(() => {
    if (!enabled) return
    activeRef.current = true
    void load(false)
    return () => {
      activeRef.current = false
    }
  }, [enabled, load])

  const canManage = Boolean(
    state.context &&
      !state.context.readOnly &&
      state.context.permissions.includes('mcp.manage') &&
      state.context.permissions.includes('mcp.activate'),
  )

  const install = useCallback(
    async (entry: McpMarketEntry, secrets: Readonly<Record<string, string>>): Promise<void> => {
      const context = state.context ?? (await ResourceAdminApi.context())
      const api = new ResourceAdminApi(context)
      setState((current) => ({ ...current, busyId: entry.id }))
      try {
        const refs: Record<string, string> = {}
        const required = requiredMcpFields(entry)
        if (required.length > 0) {
          const creds = new CredentialsApi()
          for (const field of required) {
            const raw = (secrets[field.name] ?? '').trim()
            if (!raw) throw new Error(`Missing required credential: ${field.name}`)
            const created = await creds.create(`${entry.name} · ${field.name}`, raw)
            refs[field.name] = created.id
          }
        }
        const definition = mcpDefinitionOf(entry, refs)
        const createReceipt = await api.mcpCreate(definition)
        await waitForOperation(api, createReceipt.operationId)
        let server = await api.mcpGet(entry.id)
        if (context.permissions.includes('mcp.trust')) {
          const trustReceipt = await api.mcpTrust(server.serverId, server.revision, 'trusted')
          await waitForOperation(api, trustReceipt.operationId)
          server = await api.mcpGet(entry.id)
        }
        if (context.permissions.includes('mcp.activate')) {
          const enableReceipt = await api.mcpEnable(server.serverId, server.revision)
          await waitForOperation(api, enableReceipt.operationId, ENABLE_POLL_DELAYS, 15)
        }
        await load(false)
      } catch (error) {
        await load(false).catch(() => undefined)
        throw new Error(error instanceof Error ? error.message : resourceAdminError(error).message)
      } finally {
        if (activeRef.current)
          setState((current) => (current.busyId === entry.id ? { ...current, busyId: undefined } : current))
      }
    },
    [state.context, load],
  )

  const toggle = useCallback(
    async (server: McpServerDescriptor, next: boolean): Promise<void> => {
      const context = state.context ?? (await ResourceAdminApi.context())
      const api = new ResourceAdminApi(context)
      setState((current) => ({ ...current, busyId: server.serverId }))
      try {
        const receipt = next
          ? await api.mcpEnable(server.serverId, server.revision)
          : await api.mcpDisable(server.serverId, server.revision)
        await waitForOperation(
          api,
          receipt.operationId,
          next ? ENABLE_POLL_DELAYS : POLL_DELAYS,
          next ? 15 : 25,
        )
        await load(false)
      } finally {
        if (activeRef.current)
          setState((current) =>
            current.busyId === server.serverId ? { ...current, busyId: undefined } : current,
          )
      }
    },
    [state.context, load],
  )

  const remove = useCallback(
    async (server: McpServerDescriptor): Promise<void> => {
      const context = state.context ?? (await ResourceAdminApi.context())
      const api = new ResourceAdminApi(context)
      setState((current) => ({ ...current, busyId: server.serverId }))
      try {
        if (server.desired === 'enabled') {
          const disableReceipt = await api.mcpDisable(server.serverId, server.revision)
          await waitForOperation(api, disableReceipt.operationId)
        }
        const receipt = await api.mcpRemove(server.serverId, server.revision)
        await waitForOperation(api, receipt.operationId)
        await load(false)
      } finally {
        if (activeRef.current)
          setState((current) =>
            current.busyId === server.serverId ? { ...current, busyId: undefined } : current,
          )
      }
    },
    [state.context, load],
  )

  return useMemo(
    () => ({
      state,
      canManage,
      load,
      install,
      toggle,
      remove,
    }),
    [state, canManage, load, install, toggle, remove],
  )
}
