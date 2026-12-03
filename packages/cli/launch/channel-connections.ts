import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import {
  type ChannelManifest,
  configurationRevision,
  type JsonValue,
  type ProfileServiceReceipt,
  type SessionMeta,
} from '@agnes/protocol'
import type { Client } from '@agnes/sdk'
import { ChannelRefusal } from './channel-dedicated.js'
import type { Health, Instance } from './channel-workbench.js'

const INSTANCE_ID = /^[a-z][a-z0-9-]{0,47}$/
const SECRET_REF = /^secret:\/\/[a-z0-9-]+\/[a-z0-9._-]+$/
const AGENT_REF = /^[a-zA-Z0-9@_./#-]+$/
const MAX_CACHED_IDS = 256

/** Maps (client, extension + operationId) -> generated standalone bot-* id across approval retries. */
const generatedIds = new WeakMap<Client, Map<string, string>>()

function refuse(reason?: 'exists' | 'stale'): never {
  throw new ChannelRefusal(reason)
}

function cacheKey(extension: string, operationId: string): string {
  return `${extension}\0${operationId}`
}

function getCachedId(client: Client, extension: string, operationId: string): string | undefined {
  return generatedIds.get(client)?.get(cacheKey(extension, operationId))
}

function allocateStandaloneId(
  client: Client,
  extension: string,
  operationId: string,
  providerId: string,
  existingIds: Set<string>,
): string {
  let map = generatedIds.get(client)
  if (!map) {
    map = new Map()
    generatedIds.set(client, map)
  }
  const key = cacheKey(extension, operationId)
  const cached = map.get(key)
  if (cached) return cached
  const slug =
    providerId
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36) || 'channel'
  let candidate = `bot-${slug}-${randomBytes(3).toString('hex')}`
  for (let attempt = 0; attempt < 8 && existingIds.has(candidate); attempt++) {
    candidate = `bot-${slug}-${randomBytes(3).toString('hex')}`
  }
  if (existingIds.has(candidate) || !INSTANCE_ID.test(candidate)) refuse('exists')
  if (map.size >= MAX_CACHED_IDS) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, candidate)
  return candidate
}

export function validateCredentialRefs(
  declared: ChannelManifest['credentials'],
  raw: unknown,
): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse()
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > 32) refuse()
  const allowed = new Set([...declared.required, ...declared.optional])
  const out = Object.create(null) as Record<string, string>
  for (const [key, value] of entries) {
    if (
      key === '__proto__' ||
      !allowed.has(key) ||
      typeof value !== 'string' ||
      value.length > 256 ||
      !SECRET_REF.test(value)
    ) {
      refuse()
    }
    out[key] = value
  }
  if (declared.required.some((key) => !Object.hasOwn(out, key) || !out[key])) refuse()
  const plain: Record<string, string> = {}
  for (const [key, value] of Object.entries(out)) {
    Object.defineProperty(plain, key, { value, enumerable: true, configurable: true, writable: true })
  }
  return plain
}

function validateAllowFrom(raw: unknown): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > 1024) refuse()
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 256) refuse()
  }
  return [...(raw as string[])]
}

function validateConfig(raw: unknown): JsonValue {
  if (raw === undefined) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse()
  return raw as JsonValue
}

function validatePolicyFields(params: Record<string, unknown>): {
  label?: string
  mode: 'shared' | 'dedicated'
  unboundPolicy: 'guide' | 'auto-create' | 'silent'
  requireMention: boolean
} {
  let label: string | undefined
  if (params.label !== undefined) {
    if (typeof params.label !== 'string' || params.label.length > 128) refuse()
    label = params.label
  }
  let mode: 'shared' | 'dedicated' = 'shared'
  if (params.mode !== undefined) {
    if (params.mode !== 'shared' && params.mode !== 'dedicated') refuse()
    mode = params.mode
  }
  let unboundPolicy: 'guide' | 'auto-create' | 'silent' = 'silent'
  if (params.unboundPolicy !== undefined) {
    if (
      params.unboundPolicy !== 'guide' &&
      params.unboundPolicy !== 'auto-create' &&
      params.unboundPolicy !== 'silent'
    ) {
      refuse()
    }
    unboundPolicy = params.unboundPolicy
  }
  if (params.requireMention !== undefined && typeof params.requireMention !== 'boolean') refuse()
  return {
    ...(label !== undefined ? { label } : {}),
    mode,
    unboundPolicy,
    requireMention: params.requireMention !== false,
  }
}

async function resolveRegisteredWorkspaces(client: Client): Promise<{ workspaceId: string; path: string }[]> {
  return (await client.workspace.list()).items.flatMap((item) =>
    item.workspaceId && item.available && isAbsolute(item.path)
      ? [{ workspaceId: item.workspaceId, path: item.path }]
      : [],
  )
}

function matchWorkspace(raw: unknown, registered: { workspaceId: string; path: string }[]): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) refuse()
  const matched = registered.find((item) => item.path === raw || item.workspaceId === raw)
  if (!matched) refuse()
  return matched.path
}

async function validateWorkspaces(
  client: Client,
  params: Record<string, unknown>,
): Promise<{ workspace?: string; allowedWorkspaces?: string[] }> {
  if (params.workspace === undefined && params.allowedWorkspaces === undefined) return {}
  const registered = await resolveRegisteredWorkspaces(client)
  const workspace = params.workspace !== undefined ? matchWorkspace(params.workspace, registered) : undefined
  let allowedWorkspaces: string[] | undefined
  if (params.allowedWorkspaces !== undefined) {
    if (!Array.isArray(params.allowedWorkspaces) || params.allowedWorkspaces.length > 64) refuse()
    const resolved: string[] = []
    for (const entry of params.allowedWorkspaces) {
      const path = matchWorkspace(entry, registered)
      if (!resolved.includes(path)) resolved.push(path)
    }
    allowedWorkspaces = resolved
  }
  return {
    ...(workspace !== undefined ? { workspace } : {}),
    ...(allowedWorkspaces !== undefined ? { allowedWorkspaces } : {}),
  }
}

async function validateAgent(client: Client, profile: string, raw: unknown): Promise<string | undefined> {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512 || !AGENT_REF.test(raw)) refuse()
  if (raw === 'default') return 'default'
  const agents = (await client.packages.list({ profile })).packages.flatMap((item) => item.agents ?? [])
  if (!agents.some((item) => item.ref === raw)) refuse()
  return raw
}

export interface ConnectionDeps {
  client: Client
  profile: string
  catalog(): Promise<{ extension: string; manifest: ChannelManifest }[]>
  sessions(): Promise<SessionMeta[]>
  scoped<T>(
    extension: string,
    service: string,
    input?: unknown,
    operationId?: string,
    expectedConfigurationRevision?: string,
  ): Promise<T>
  replay(extension: string, operationId: string): Promise<ProfileServiceReceipt | undefined>
}

/**
 * Unified v2 connection create/edit flow without requiring a sessionId.
 * Creates standalone `bot-<provider>-<hex>` instances and updates existing `bot-*`, `s-*`, and `d-*` instances.
 */
export function unifiedConnections(deps: ConnectionDeps) {
  const { client, profile, catalog, sessions, scoped, replay } = deps
  const configureConnection = async (params: Record<string, unknown>) => {
    const extension = typeof params.extension === 'string' ? params.extension : ''
    const operationId = typeof params.operationId === 'string' ? params.operationId : ''
    const expected = typeof params.configurationRevision === 'string' ? params.configurationRevision : ''
    if (!extension || !operationId || !expected) refuse()
    const provider = (await catalog()).find((item) => item.extension === extension)
    if (!provider) refuse()

    const requestedId =
      params.instanceId === undefined
        ? undefined
        : typeof params.instanceId === 'string' && INSTANCE_ID.test(params.instanceId)
          ? params.instanceId
          : refuse()

    // Read configuration before replay so the Host settles any stale pending approval operation.
    const configuration = await scoped<{ output: { instances: Instance[] } }>(extension, 'configuration')
    const replayed = await replay(extension, operationId)
    if (replayed) {
      const instanceId = requestedId ?? getCachedId(client, extension, operationId) ?? ''
      return { receipt: replayed, instanceId }
    }
    if (configurationRevision(configuration.output) !== expected) refuse('stale')

    const existingInstances = configuration.output.instances
    const cachedCreateId = getCachedId(client, extension, operationId)
    const isEdit =
      requestedId !== undefined &&
      (existingInstances.some((item) => item.id === requestedId) || requestedId !== cachedCreateId)
    if (isEdit) {
      if (!existingInstances.some((item) => item.id === requestedId)) refuse()
      const [check, ownedList] = await Promise.all([
        scoped<{ output: { instances: Health[] } }>(extension, 'check'),
        sessions(),
      ])
      const owned = new Set(ownedList.map((item) => item.sessionId))
      const health = check.output.instances.find((item) => item.id === requestedId)
      if (
        !health ||
        !Array.isArray(health.bindings) ||
        health.bindings.some((binding) => !owned.has(binding.sessionId))
      ) {
        refuse()
      }
    }

    const credentialRefs = validateCredentialRefs(provider.manifest.credentials, params.credentialRefs)
    const allowFrom = validateAllowFrom(params.allowFrom)
    const config = validateConfig(params.config)
    const policy = validatePolicyFields(params)
    const workspaceFields = await validateWorkspaces(client, params)
    const agent = await validateAgent(client, profile, params.agent)

    if (
      policy.unboundPolicy === 'auto-create' &&
      (allowFrom.length === 0 || !workspaceFields.workspace || !agent)
    ) {
      refuse()
    }

    const existingIds = new Set(existingInstances.map((item) => item.id))
    const instanceId =
      requestedId ?? allocateStandaloneId(client, extension, operationId, provider.manifest.id, existingIds)
    if (!isEdit && existingIds.has(instanceId)) refuse('exists')

    const next: Instance = {
      id: instanceId,
      ...(policy.label !== undefined ? { label: policy.label } : {}),
      mode: policy.mode,
      ...(workspaceFields.allowedWorkspaces !== undefined
        ? { allowedWorkspaces: workspaceFields.allowedWorkspaces }
        : {}),
      unboundPolicy: policy.unboundPolicy,
      ...(workspaceFields.workspace !== undefined ? { workspace: workspaceFields.workspace } : {}),
      ...(agent !== undefined ? { agent } : {}),
      credentialRefs,
      allowFrom,
      requireMention: policy.requireMention,
      config,
    }

    const instances = isEdit
      ? existingInstances.map((item) => (item.id === instanceId ? next : item))
      : [...existingInstances, next]
    if (instances.length > 32) refuse()

    const receipt = await scoped<ProfileServiceReceipt>(
      extension,
      'configure',
      { instances },
      operationId,
      expected,
    )
    return { receipt, instanceId }
  }
  return { configureConnection }
}
