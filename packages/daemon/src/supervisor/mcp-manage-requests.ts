import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { type ConnectionState, connActor, type LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import {
  acquirePermissionLease,
  assertCurrentPermission,
  PermissionGrantUnavailable,
  type PrompterAnswer,
  PrompterRouter,
} from '@agnes/daemon-rpc/local/prompter'
import {
  type Actor,
  type ApprovalReason,
  jcs,
  type McpServerDefinitionInput,
  type McpServerDescriptor,
  permissionEffectAdmission,
  type ResourceControlMethodName,
  type ResourceOperationReceipt,
  rpcError,
  validateResourceControlData,
} from '@agnes/protocol'
import { deploymentMcpPolicy } from '@agnes/resource-control-daemon'
import { validateManagedHttpUrl } from '@agnes/resource-control-runtime'
import {
  localResourceAuthority,
  type ResourceAuthorityResolver,
  type ResourceControlService,
  type ResourceControlStore,
} from '@agnes/resource-control-store'
import { managementConnection } from './management-connection.js'

type ReceiptVia = 'rejected' | 'cancelled' | 'unavailable' | 'timeout'
type Receipt = {
  proposalId: string
  owner: string
  sessionKey: string
  revision: string
  serverId: string
  state: 'prepared' | 'registered' | 'submitted' | 'cancelled' | 'failed'
  operationId?: string
  /** Why a non-allow ended. A user decision stays terminal; a deadline or no approver can be asked again. */
  via?: ReceiptVia
  reason?: ApprovalReason
  answeredBy?: Actor
}
/** Collapse a prompter answer onto the receipt. A deadline is not a user rejection. */
function receiptVia(answer: PrompterAnswer): ReceiptVia {
  if (typeof answer === 'object') {
    if (answer.reason === 'deadline') return 'timeout'
    if (answer.verdict === 'cancelled') return 'cancelled'
    if (answer.verdict === 'rejected') return 'rejected'
  }
  return answer === 'cancelled' ? 'cancelled' : 'unavailable'
}
type Proposal = { receipt: Receipt; definition: McpServerDefinitionInput; expires: number; busy: boolean }
const digest = (value: unknown) => createHash('sha256').update(jcs(value)).digest('hex')
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const fail = (code: string): never => {
  throw rpcError('SEMANTIC_REJECTED', { code })
}
async function executablePath(value: string): Promise<string> {
  const candidates = isAbsolute(value)
    ? [value]
    : value.includes('/') || value.includes('\\')
      ? []
      : (process.env.PATH ?? '')
          .split(delimiter)
          .filter(Boolean)
          .map((dir) => join(dir, value))
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      return await realpath(candidate)
    } catch {
      /* Try the next PATH directory. */
    }
  }
  return fail('MCP_EXECUTABLE_NOT_FOUND')
}

/** Requests arrive only on the authenticated worker channel. No model-accessible admin RPC. */
export function createMcpManageRequests(options: {
  directory: string
  profile: string
  service: ResourceControlService
  store?: ResourceControlStore
  authority?: ResourceAuthorityResolver
  connections?(): ConnectionState[]
  current(sessionKey: string): ConnectionState | undefined
  endpoint(conn: ConnectionState): LocalEndpoint | undefined
  owner(sessionKey: string): { principalId: string; active: boolean } | undefined
}) {
  const proposals = new Map<string, Proposal>()
  const pending = new Map<string, AbortController>()
  const policy = deploymentMcpPolicy(process.env, options.profile)
  const directory = join(options.directory, 'mcp-onboarding')
  const receiptPath = (id: string) => join(directory, `${id}.json`)
  const save = async (receipt: Receipt) => {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const temporary = `${receiptPath(receipt.proposalId)}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(receipt), { mode: 0o600 })
    await rename(temporary, receiptPath(receipt.proposalId))
  }
  return async (
    sessionKey: string,
    requestId: string,
    method: string,
    raw: unknown,
    workerSignal?: AbortSignal,
  ): Promise<unknown> => {
    const requestKey = `${sessionKey}\0${requestId}`
    if (method === 'mcp-manage-abort') {
      if (object(raw) && typeof raw.requestId === 'string')
        pending.get(`${sessionKey}\0${raw.requestId}`)?.abort()
      return undefined
    }
    const live = managementConnection(options, sessionKey, 'MCP_LOCAL_OWNER_REQUIRED')
    const conn = live.get()
    const assertActive = () => {
      live.get()
    }
    await assertCurrentPermission()
    assertActive()
    if (!conn || !options.store) throw rpcError('CAPABILITY_DENIED')
    if (
      !object(raw) ||
      Object.keys(raw).some(
        (key) =>
          !['input', 'sessionKey', 'toolUseId', 'leaseId', 'packageId', 'snapshotId', 'rowId'].includes(key),
      ) ||
      raw.sessionKey !== sessionKey ||
      !['toolUseId', 'leaseId', 'packageId', 'snapshotId', 'rowId'].every(
        (key) =>
          typeof raw[key] === 'string' &&
          (raw[key] as string).length > 0 &&
          (raw[key] as string).length <= 512,
      ) ||
      !object(raw.input)
    )
      throw rpcError('INVALID_PARAMS')
    const input = raw.input
    if (
      !['prepare', 'commit', 'status', 'cancel', 'list'].includes(String(input.action)) ||
      Object.keys(input).some((key) => !['action', 'definition', 'proposalId'].includes(key))
    )
      throw rpcError('INVALID_PARAMS')
    if (pending.size >= 32) fail('MCP_REQUEST_LIMIT')
    const controller = new AbortController()
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(120_000),
      ...(workerSignal ? [workerSignal] : []),
    ])
    pending.set(requestKey, controller)
    const authority = () => {
      assertActive()
      signal.throwIfAborted()
      const value = (options.authority ?? localResourceAuthority())({ conn: live.get() })
      if (!value) throw rpcError('CAPABILITY_DENIED')
      return value
    }
    let lease: Awaited<ReturnType<typeof acquirePermissionLease>>
    const admission = permissionEffectAdmission({
      verify: async () => {
        if (lease) await lease.verify()
        else await assertCurrentPermission()
      },
      signals: [signal],
      assertBound: () => {
        lease?.assertActive()
        authority()
      },
      unavailable: () =>
        signal.reason instanceof Error ? signal.reason : new Error('MCP_PERMISSION_REVOKED'),
    })
    const verifyPermission = admission.verify
    const call = async (name: ResourceControlMethodName, params: Record<string, unknown>) => {
      await verifyPermission()
      return options.service.call(
        name,
        { ...params, profile: options.profile },
        {
          ...authority(),
          ...(lease ? { admission } : {}),
        },
      )
    }
    const effect = async (name: ResourceControlMethodName, params: Record<string, unknown>, id: string) => {
      const auth = authority()
      return (await call(name, {
        ...params,
        clientId: auth.clientId,
        commandId: id,
      })) as ResourceOperationReceipt
    }
    const get = async (serverId: string) =>
      (await call('_agnes/v1/mcp.servers.get', { serverId })) as McpServerDescriptor
    const list = async () => {
      const items: McpServerDescriptor[] = []
      let cursor: string | undefined
      do {
        const page = (await call('_agnes/v1/mcp.servers.list', cursor ? { cursor } : {})) as {
          items: McpServerDescriptor[]
          nextCursor?: string
        }
        items.push(...page.items)
        cursor = page.nextCursor
      } while (cursor)
      return items
    }
    const publicReceipt = async (receipt: Receipt) => {
      if (receipt.state === 'prepared' || receipt.state === 'cancelled' || receipt.state === 'failed')
        return {
          proposalId: receipt.proposalId,
          state: receipt.state,
          serverId: receipt.serverId,
          ...(receipt.via ? { via: receipt.via } : {}),
          ...(receipt.reason ? { reason: receipt.reason } : {}),
        }
      const row = await get(receipt.serverId)
      const status = (await call('_agnes/v1/mcp.servers.status', { serverId: receipt.serverId })) as {
        connectionState: string
        observedRevision: string | null
        toolCount: number
        lastSafeError?: { code: string }
      }
      const operation = receipt.operationId
        ? ((await call('_agnes/v1/resources.operation.get', { operationId: receipt.operationId })) as {
            state: string
          })
        : undefined
      const ready =
        row.revision === receipt.revision &&
        row.trust === 'trusted' &&
        row.desired === 'enabled' &&
        status.connectionState === 'ready' &&
        status.observedRevision === receipt.revision
      if (!ready && (operation?.state === 'failed' || operation?.state === 'cancelled'))
        return {
          proposalId: receipt.proposalId,
          serverId: receipt.serverId,
          state: operation.state,
          connectionState: status.connectionState,
          code: status.lastSafeError?.code ?? 'MCP_CONNECT_FAILED',
          message:
            'MCP is registered, but the connection is not ready. Open AGH Settings → MCP and fix the connection. Do not report the tools as available.',
        }
      return {
        proposalId: receipt.proposalId,
        serverId: receipt.serverId,
        state:
          row.revision !== receipt.revision
            ? 'changed'
            : ready
              ? 'ready'
              : row.trust !== 'trusted'
                ? 'blocked'
                : row.desired === 'disabled'
                  ? 'disabled'
                  : receipt.state,
        connectionState: status.connectionState,
        toolCount: status.toolCount,
        effective: 'next-turn',
        message: ready
          ? 'MCP is connected in AGH. Use this turn’s actual tool list to decide whether it can be called.'
          : 'The server is registered in AGH under Settings → MCP. The connection and tool snapshot apply at a turn boundary. Finish this reply and verify on the next turn.',
      }
    }
    try {
      if (input.action === 'list')
        return {
          host: 'Agnes Harness',
          items: (await list()).map((row) => ({
            serverId: row.serverId,
            name: row.displayName,
            state: row.actual,
            enabled: row.desired === 'enabled',
          })),
        }
      if (input.action === 'prepare') {
        if (!validateResourceControlData('McpServerDefinitionInput', input.definition).ok)
          throw rpcError('INVALID_PARAMS')
        const definition = structuredClone(input.definition) as McpServerDefinitionInput
        if (definition.toolReviews !== undefined) fail('MCP_TOOL_REVIEW_AUTHORITY_REQUIRED')
        if (definition.secretBinding.kind !== 'none') fail('MCP_CREDENTIALS_USE_AGH_SETTINGS')
        if (definition.transport.kind === 'stdio') {
          const resolvedExecutable = await executablePath(definition.transport.executable)
          if (policy.localStartApprovals) definition.transport.executable = resolvedExecutable
          if (
            !policy.localStartApprovals &&
            !policy.allowedExecutables.includes(definition.transport.executable)
          )
            fail('MCP_DEPLOYMENT_POLICY_DENIED')
        } else validateManagedHttpUrl(new URL(definition.transport.url), policy)
        if (!validateResourceControlData('McpServerDefinitionInput', definition).ok)
          throw rpcError('INVALID_PARAMS')
        for (const [id, p] of proposals) if (!p.busy && p.expires < Date.now()) proposals.delete(id)
        if (proposals.size >= 32) fail('MCP_PROPOSAL_LIMIT')
        const revision = digest(definition)
        const prior = (await list()).find((row) => row.serverId === definition.serverId)
        if (prior && prior.revision !== revision) fail('MCP_DEFINITION_CONFLICT')
        const receipt: Receipt = {
          proposalId: `mcp-onboard-${randomUUID()}`,
          owner: authority().principalId,
          sessionKey,
          revision,
          serverId: definition.serverId,
          state: 'prepared',
        }
        proposals.set(receipt.proposalId, { receipt, definition, expires: Date.now() + 600_000, busy: false })
        return {
          proposalId: receipt.proposalId,
          state: 'prepared',
          target: 'Agnes Harness',
          name: definition.displayName,
          transport: definition.transport,
          shared: 'current-profile',
          next: 'commit asks the local user to approve this exact configuration',
        }
      }
      if (typeof input.proposalId !== 'string' || !/^mcp-onboard-[a-f0-9-]{36}$/.test(input.proposalId))
        throw rpcError('INVALID_PARAMS')
      const proposal = proposals.get(input.proposalId)
      let receipt = proposal?.receipt
      if (!receipt) {
        try {
          receipt = JSON.parse(await readFile(receiptPath(input.proposalId), 'utf8')) as Receipt
        } catch {
          fail('MCP_REQUEST_NOT_FOUND')
        }
      }
      if (!receipt || receipt.owner !== authority().principalId || receipt.sessionKey !== sessionKey)
        throw rpcError('CAPABILITY_DENIED')
      if (input.action === 'status') return publicReceipt(receipt)
      if (proposal?.busy) fail('MCP_REQUEST_BUSY')
      if (input.action === 'cancel') {
        if (receipt.operationId)
          await effect(
            '_agnes/v1/resources.operation.cancel',
            { operationId: receipt.operationId },
            `${receipt.proposalId}-cancel`,
          )
        receipt.state = 'cancelled'
        receipt.via = 'cancelled'
        await save(receipt)
        return publicReceipt(receipt)
      }
      // A deadline or a missing approver is not a decision, so the next commit asks again.
      const unanswered =
        receipt.state === 'cancelled' && (receipt.via === 'timeout' || receipt.via === 'unavailable')
      if (receipt.state !== 'prepared' && !unanswered) return publicReceipt(receipt)
      if (!proposal || proposal.expires < Date.now())
        throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_PROPOSAL_EXPIRED' })
      proposal.busy = true
      try {
        const sandbox =
          proposal.definition.transport.kind === 'stdio'
            ? `\nSandbox: ${'sandboxProfile' in proposal.definition ? (proposal.definition.sandboxProfile ?? 'strict') : 'strict'}${'workspacePath' in proposal.definition ? `; workspace: ${proposal.definition.workspacePath}` : ''}. off-with-warning permits full host access.`
            : ''
        const summary = `Connect to Agnes Harness: ${proposal.definition.displayName}\n${JSON.stringify(proposal.definition.transport)}${sandbox}\nShared by sessions in the current AGH profile. This registers, trusts, and enables this configuration. The start command may download and run third-party software. This approval covers only this configuration and does not change other clients.`
        const prompt = new PrompterRouter({
          record: () => {},
          connections: live.candidates,
          originOf: () => live.candidates()[0],
          clock: Date.now,
          endpointFor: (target) => {
            const ep = options.endpoint(target)
            if (!ep) throw new Error('closed')
            return ep
          },
        })
        const answer = await prompt.ask(
          {
            requestId: `mcp-${randomUUID()}`,
            kind: 'tool',
            sessionKey,
            stepId: 'mcp-manage',
            toolUseId: raw.toolUseId as string,
            summary,
            risk: 'always',
            actor: connActor(conn),
            taint: false,
            bindingHash: receipt.revision,
            deadline: new Date(Date.now() + 110_000).toISOString(),
            scope: 'mcp.connect',
            options: ['allowed-once', 'rejected'],
          },
          { signal },
        )
        const verdict = typeof answer === 'string' ? answer : answer.verdict
        if (typeof answer === 'object') {
          if (answer.answeredBy) receipt.answeredBy = answer.answeredBy
          if (answer.reason) receipt.reason = answer.reason
        }
        if (!['allowed-once', 'allowed-session', 'allowed-permanent'].includes(verdict)) {
          receipt.state = 'cancelled'
          receipt.via = receiptVia(answer)
          await save(receipt)
          return publicReceipt(receipt)
        }
        lease = await acquirePermissionLease(
          { scope: 'mcp.connect', bindingHash: receipt.revision, sessionKey },
          signal,
        )
        const prior = (await list()).find((row) => row.serverId === receipt.serverId)
        if (prior && prior.revision !== receipt.revision) fail('MCP_DEFINITION_CONFLICT')
        await verifyPermission()
        // Persist intent before admission. Recovery never silently repeats approval or an unknown write.
        delete receipt.via
        delete receipt.reason
        receipt.state = 'registered'
        await save(receipt)
        if (!prior)
          await effect(
            '_agnes/v1/mcp.servers.create',
            { definition: proposal.definition },
            `${receipt.proposalId}-create`,
          )
        await effect(
          '_agnes/v1/mcp.servers.trust.set',
          { serverId: receipt.serverId, expectedRevision: receipt.revision, trust: 'trusted' },
          `${receipt.proposalId}-trust`,
        )
        if (policy.localStartApprovals && proposal.definition.transport.kind === 'stdio') {
          await verifyPermission()
          await options.store.mcp.approveLocalStart(
            options.profile,
            receipt.serverId,
            receipt.revision,
            lease ? admission : undefined,
          )
        }
        const enabled = await effect(
          '_agnes/v1/mcp.servers.enable',
          { serverId: receipt.serverId, expectedRevision: receipt.revision },
          `${receipt.proposalId}-enable`,
        )
        receipt.operationId = enabled.operationId
        receipt.state = 'submitted'
        await save(receipt)
        return publicReceipt(receipt)
      } catch (error) {
        if (error instanceof PermissionGrantUnavailable) {
          receipt.state = 'cancelled'
          receipt.via = 'unavailable'
          delete receipt.reason
          await save(receipt)
          return publicReceipt(receipt)
        }
        if (receipt.state !== 'prepared' && receipt.state !== 'cancelled' && receipt.state !== 'submitted') {
          receipt.state = 'failed'
          await save(receipt)
        }
        throw error
      } finally {
        proposal.busy = false
      }
    } finally {
      pending.delete(requestKey)
    }
  }
}
