import {
  type PackageBlocker,
  type PackageCatalogDescriptor,
  type PackageCollectionSummary,
  type PackageInstalledDescriptor,
  type PackageOperation,
  type PackagePreview,
  type PackageSource,
  resolvePluginMetadata,
} from '@agnes/protocol'
import { AdminApiError, type PluginAdminApi } from '@agnes/web-admin/admin/plugins/api'
import { terminal } from '@agnes/web-ui'
import { type CommunityRepository, communityText } from './community-market.js'

const POLL_INTERVAL_MS = 200
const POLL_TIMEOUT_MS = 30_000
const LOCAL_SOURCES = new Set(['file', 'local', 'workspace', 'path'])

export type ChannelSuiteMember = Readonly<{
  id: string
  name: string
  summary: string
  version: string
  source: PackageSource
  origin: string
  installed: boolean
}>

export type ResolvedChannelSuite = Readonly<{
  id: string
  name: string
  description: string
  curated: boolean
  members: readonly ChannelSuiteMember[]
}>

export type SuiteReviewStatus = 'inspecting' | 'ready' | 'blocked' | 'failed' | 'installing' | 'installed'

export type SuiteMemberReview = Readonly<{
  member: ChannelSuiteMember
  status: SuiteReviewStatus
  preview?: PackagePreview | undefined
  blockers: readonly PackageBlocker[]
  policyBlocked: boolean
  error?: string | undefined
}>

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string

function isInstalledAtVersion(
  installed: readonly PackageInstalledDescriptor[],
  id: string,
  version: string,
): boolean {
  return installed.some((row) => row.id === id && row.version === version)
}

function collectChannelMembers(
  groups: readonly (readonly PackageCatalogDescriptor[])[],
  community: readonly CommunityRepository[],
  installed: readonly PackageInstalledDescriptor[],
  locale: 'en' | 'zh-CN',
): Map<string, ChannelSuiteMember> {
  const members = new Map<string, ChannelSuiteMember>()
  for (const group of groups) {
    const item = group[0]
    if (!item?.provides?.includes('channel')) continue
    const purpose = resolvePluginMetadata(item.metadata, locale)
    const origin =
      item.presentation?.origin ?? (LOCAL_SOURCES.has(item.source.type) ? 'local-source' : 'third-party')
    members.set(item.id, {
      id: item.id,
      name: purpose?.displayName ?? item.id,
      summary: purpose?.summary ?? '',
      version: item.version,
      source: item.source,
      origin,
      installed: isInstalledAtVersion(installed, item.id, item.version),
    })
  }
  for (const row of community) {
    const id = String(row.id)
    if (members.has(id)) continue
    const latest = row.versions?.[0]
    if (!latest || !('compatibility' in latest) || !latest.provides?.includes('channel')) continue
    members.set(id, {
      id,
      name: communityText(row.title, locale) || row.name || row.fullName,
      summary: communityText(row.summary, locale) || row.description || '',
      version: latest.version,
      source: latest.source,
      origin: 'third-party',
      installed: isInstalledAtVersion(installed, id, latest.version),
    })
  }
  return members
}

/**
 * Resolve logical channel collections from discovered catalog/community channel connectors.
 * Never hardcodes official package IDs; every connector remains independently listed in the market.
 */
export function resolveChannelSuites({
  groups,
  community,
  installed,
  collections,
  locale,
}: {
  groups: readonly (readonly PackageCatalogDescriptor[])[]
  community: readonly CommunityRepository[]
  installed: readonly PackageInstalledDescriptor[]
  collections: readonly PackageCollectionSummary[]
  locale: 'en' | 'zh-CN'
}): ResolvedChannelSuite[] {
  const byId = collectChannelMembers(groups, community, installed, locale)
  if (!byId.size) return []
  const suites: ResolvedChannelSuite[] = []
  const seen = new Set<string>()
  for (const collection of collections) {
    if (!collection.provides.includes('channel') || seen.has(collection.id)) continue
    const resolvedMembers = collection.memberIds
      .map((id) => byId.get(id))
      .filter((member): member is ChannelSuiteMember => member !== undefined)
    if (resolvedMembers.length < 2 && !(collection.curated === true && resolvedMembers.length >= 1)) continue
    seen.add(collection.id)
    suites.push({
      id: collection.id,
      name: collection.name,
      description: collection.description ?? '',
      curated: collection.curated === true,
      members: resolvedMembers,
    })
  }
  if (!suites.length && byId.size >= 2) {
    suites.push({
      id: 'channel-suite',
      name: '',
      description: '',
      curated: false,
      members: [...byId.values()],
    })
  }
  return suites
}

function waitForPoll(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function pollPackageOperation(
  api: PluginAdminApi,
  operationId: string,
  signal: AbortSignal,
  timeoutMessage: string,
): Promise<PackageOperation> {
  const deadline = Date.now() + POLL_TIMEOUT_MS
  while (!signal.aborted && Date.now() < deadline) {
    const operation = await api.operation(operationId)
    signal.throwIfAborted()
    if (terminal(operation)) return operation
    await waitForPoll(POLL_INTERVAL_MS, signal)
  }
  signal.throwIfAborted()
  throw new Error(timeoutMessage)
}

function errorBlockers(error: unknown): readonly PackageBlocker[] {
  if (error instanceof AdminApiError && error.details.blockers?.length) return error.details.blockers
  const details = (error as { details?: { blockers?: readonly PackageBlocker[] } } | null)?.details
  return details?.blockers?.length ? details.blockers : []
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof AdminApiError && error.details.message) return error.details.message
  if (error instanceof Error && error.message) return error.message
  return fallback
}

/** Independently inspect one suite member so policy blockers or errors never contaminate siblings. */
export async function inspectSuiteMember(
  api: PluginAdminApi,
  member: ChannelSuiteMember,
  signal: AbortSignal,
  t: Text,
): Promise<SuiteMemberReview> {
  try {
    signal.throwIfAborted()
    const receipt = await api.inspect(member.source)
    const operation = await pollPackageOperation(
      api,
      receipt.operationId,
      signal,
      t('market.channelSuite.error.timeout'),
    )
    if (operation.state !== 'completed' || !operation.preview) {
      const blockers = operation.error?.blockers ?? []
      if (blockers.length > 0) {
        return {
          member,
          status: 'blocked',
          blockers,
          policyBlocked: blockers.some((blocker) => blocker.code === 'policy'),
          error: operation.error?.safeMessage,
        }
      }
      return {
        member,
        status: 'failed',
        blockers: [],
        policyBlocked: false,
        error: operation.error?.safeMessage ?? t('market.channelSuite.error.inspectFailed'),
      }
    }
    const { preview } = operation
    if (preview.id !== member.id) {
      return {
        member,
        status: 'failed',
        blockers: [],
        policyBlocked: false,
        error: t('market.channelSuite.error.idMismatch'),
      }
    }
    const blockers = preview.blockers
    return {
      member,
      status: blockers.length > 0 ? 'blocked' : 'ready',
      preview,
      blockers,
      policyBlocked: blockers.some((blocker) => blocker.code === 'policy'),
    }
  } catch (error) {
    if (signal.aborted) throw error
    const blockers = errorBlockers(error)
    if (blockers.length > 0) {
      return {
        member,
        status: 'blocked',
        blockers,
        policyBlocked: blockers.some((blocker) => blocker.code === 'policy'),
        error: errorText(error, t('market.channelSuite.error.inspectFailed')),
      }
    }
    return {
      member,
      status: 'failed',
      blockers: [],
      policyBlocked: false,
      error: errorText(error, t('market.channelSuite.error.inspectFailed')),
    }
  }
}

/** Install (and trust/enable when permitted) a single unblocked, inspected package independently. */
export async function installSuiteMember(
  api: PluginAdminApi,
  preview: PackagePreview,
  permissions: Readonly<{ canTrust: boolean; canActivate: boolean }>,
  signal: AbortSignal,
  t: Text,
  onInstalled?: () => void,
): Promise<{ ok: true } | { ok: false; installed: boolean; error: string }> {
  const timeout = t('market.channelSuite.error.timeout')
  const fallback = t('market.channelSuite.error.installFailed')
  let installed = false
  try {
    signal.throwIfAborted()
    const installedReceipt = await api.install(preview.source, preview.integrity)
    const installedOp = await pollPackageOperation(api, installedReceipt.operationId, signal, timeout)
    if (installedOp.state !== 'completed')
      return { ok: false, installed: false, error: installedOp.error?.safeMessage ?? fallback }
    installed = true
    onInstalled?.()

    if (preview.capabilityHash && permissions.canTrust) {
      const trustReceipt = await api.trust(preview.id, preview.integrity, preview.capabilityHash)
      const trustOp = await pollPackageOperation(api, trustReceipt.operationId, signal, timeout)
      if (trustOp.state !== 'completed')
        return { ok: false, installed: true, error: trustOp.error?.safeMessage ?? fallback }

      if (permissions.canActivate) {
        const enableReceipt = await api.enable(preview.id)
        const enableOp = await pollPackageOperation(api, enableReceipt.operationId, signal, timeout)
        if (enableOp.state !== 'completed')
          return { ok: false, installed: true, error: enableOp.error?.safeMessage ?? fallback }
      }
    }
    return { ok: true }
  } catch (error) {
    if (signal.aborted) throw error
    return { ok: false, installed, error: errorText(error, fallback) }
  }
}
