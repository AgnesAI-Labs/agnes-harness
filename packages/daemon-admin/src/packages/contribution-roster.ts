import { randomUUID } from 'node:crypto'
import type { InstalledInventory, InstalledPackage } from '@agnes/package-manager'
import {
  type ClientContribution,
  type ClientModuleListAdditiveResult,
  type ClientModuleListResult,
  type ClientModuleRosterRow,
  jcs,
} from '@agnes/protocol'

import { admissionDigest, type PresentationGrant } from './client-admission.js'
import { clientRoleBindings } from './role-selection.js'

export type ClientRegistryPackage = Pick<
  InstalledPackage,
  'id' | 'enabled' | 'trusted' | 'blockers' | 'directory' | 'capabilityHash' | 'contributions'
> & {
  entry: Pick<
    InstalledPackage['entry'],
    'integrity' | 'version' | 'previous' | 'declaredCapabilities' | 'metadata'
  >
}

type Activations = Readonly<Record<string, { identity: string; id: string; active: boolean }>>
export function reconcileContributionActivations(
  previousActivations: Activations | undefined,
  packages: readonly ClientRegistryPackage[],
): Activations {
  const activations = { ...previousActivations }
  for (const row of packages) {
    const active = row.enabled && row.trusted && row.blockers.length === 0
    const identity = jcs({ integrity: row.entry.integrity, capabilityHash: row.capabilityHash })
    const previous = activations[row.id]
    activations[row.id] = {
      identity,
      active,
      id: previous?.active && active && previous.identity === identity ? previous.id : randomUUID(),
    }
  }
  for (const packageId of Object.keys(activations))
    if (!packages.some((row) => row.id === packageId)) delete activations[packageId]
  return activations
}
export async function contributionProjection(
  row: Pick<ClientRegistryPackage, 'id' | 'entry'>,
  client: ClientContribution,
  owner: string,
  integrity: string,
  context: { profile: string; inventory?: InstalledInventory },
  activationId: string | undefined,
  moduleName = owner,
  grants?: readonly PresentationGrant[],
  choices: readonly PresentationGrant[] = [],
  additivePages?: readonly string[],
): Promise<Partial<ClientModuleRosterRow>> {
  const roles = additivePages
    ? undefined
    : grants
      ? [...new Set(grants.flatMap((grant) => grant.roles))]
      : client.presentationRoles
  const pages = grants && new Set(grants.flatMap((grant) => grant.pages))
  const installed = roles?.length
    ? context.inventory?.packages.find((candidate) => candidate.id === row.id)
    : undefined
  const presentationRoleBindings =
    roles?.length && row.entry.integrity === integrity && installed && context.inventory
      ? await clientRoleBindings(
          context.inventory.packages,
          context.profile,
          installed,
          client,
          integrity,
          client.id ?? moduleName,
          roles,
        )
      : undefined
  if (presentationRoleBindings && row.entry.integrity === integrity) {
    for (const choice of choices) {
      if (
        choice.roleChoice &&
        choice.rowId === owner &&
        choice.packageId === row.id &&
        choice.clientId === (client.id ?? moduleName)
      ) {
        for (const role of choice.roles)
          if (roles?.includes(role)) presentationRoleBindings[role] = choice.consent
      }
    }
  }
  return {
    ...(!additivePages &&
    (!pages || (row.entry.metadata?.pageEntry !== undefined && pages.has(row.entry.metadata.pageEntry)))
      ? {
          ...(row.entry.metadata?.exampleOf ? { exampleOf: row.entry.metadata.exampleOf } : {}),
          ...(row.entry.metadata?.pageEntry ? { pageEntry: row.entry.metadata.pageEntry } : {}),
        }
      : {}),
    clientId: client.id ?? moduleName,
    ...(presentationRoleBindings ? { presentationRoleBindings } : {}),
    ...(roles ? { presentationRoles: roles } : {}),
    binding: {
      lifetime: client.lifetime ?? 'session',
      owner,
      packageId: row.id,
      integrity,
      profileId: context.profile,
      activationId: activationId ?? integrity,
      availability: 'active',
    },
    ...(additivePages
      ? {
          homeEntries: additivePages.flatMap((id) => {
            const page = client.homeEntries?.find((page) => page.id === id)
            return page ? [page] : []
          }),
        }
      : client.homeEntries
        ? { homeEntries: client.homeEntries.filter((page) => !pages || pages.has(page.id)) }
        : {}),
    ...(!additivePages && client.examplePages
      ? { examplePages: client.examplePages.filter((page) => !pages || pages.has(page)) }
      : {}),
  }
}

type RowDeclarationIdentity = Readonly<{
  moduleName: string
  legacyRowIds?: readonly string[]
}>
type CanonicalRowDeclaration = RowDeclarationIdentity & Readonly<{ rowId: string }>

type RowAliasMigration = Readonly<{
  aliases: Readonly<Record<string, string>>
  ambiguous: readonly string[]
}>

/**
 * Derive row migrations from persisted declarations and the next verified declaration set.
 * Entry/style paths are deliberately absent: changing an asset path keeps the same row. A
 * module-name match is only accepted when it is unique; explicit legacyRowIds are stricter and
 * are also usable when the old declaration was written by a daemon that did not persist metadata.
 */
export function migrateRowAliases(
  previous: Readonly<Record<string, RowDeclarationIdentity>> | undefined,
  next: readonly CanonicalRowDeclaration[],
  existing: Readonly<Record<string, string>> | undefined,
): RowAliasMigration {
  const nextByRow = new Map(next.map((item) => [item.rowId, item]))
  const candidates = new Map<string, Set<string>>()
  const addCandidate = (oldRowId: string, canonicalRowId: string): void => {
    if (oldRowId === canonicalRowId) return
    const values = candidates.get(oldRowId) ?? new Set<string>()
    values.add(canonicalRowId)
    candidates.set(oldRowId, values)
  }
  for (const item of next) for (const oldRowId of item.legacyRowIds ?? []) addCandidate(oldRowId, item.rowId)
  for (const [oldRowId, old] of Object.entries(previous ?? {})) {
    for (const item of next) {
      if (old.moduleName === item.moduleName) addCandidate(oldRowId, item.rowId)
    }
  }

  const aliases = new Map<string, string>()
  const ambiguous = new Set<string>()
  const assignAlias = (oldRowId: string, canonicalRowId: string): void => {
    if (ambiguous.has(oldRowId)) return
    const previousTarget = aliases.get(oldRowId)
    if (previousTarget !== undefined && previousTarget !== canonicalRowId) {
      aliases.delete(oldRowId)
      ambiguous.add(oldRowId)
      return
    }
    aliases.set(oldRowId, canonicalRowId)
  }
  for (const [oldRowId, values] of candidates) {
    if (values.size === 1) assignAlias(oldRowId, [...values][0] as string)
    else ambiguous.add(oldRowId)
  }

  // Carry forward persisted aliases across one more canonical-id change, but only when the
  // resulting target is present in this roster. Stale history is intentionally not published.
  for (const [oldRowId, targetRowId] of Object.entries(existing ?? {})) {
    let target = targetRowId
    const seen = new Set<string>()
    while (!nextByRow.has(target) && aliases.has(target) && !seen.has(target)) {
      seen.add(target)
      target = aliases.get(target) as string
    }
    if (nextByRow.has(target) && oldRowId !== target) assignAlias(oldRowId, target)
  }

  return {
    aliases: Object.fromEntries([...aliases].sort(([left], [right]) => left.localeCompare(right))),
    ambiguous: [...ambiguous].sort(),
  }
}

export function historicalContribution(row: ClientModuleRosterRow): boolean {
  return (
    row.documentAdmission?.kind !== 'approved-additive' &&
    (row.rendererDataUrl !== undefined || row.binding?.lifetime === 'session')
  )
}

export function modulesForContributionRows(
  modules: ClientModuleListResult['modules'],
  rows: readonly ClientModuleRosterRow[],
): ClientModuleListResult['modules'] {
  return modules.filter((module) => {
    const rowId = module.rowId ?? `web:${module.packageId}`
    return rows.some(
      (row) =>
        row.documentAdmission?.kind !== 'approved-additive' &&
        row.rowId === rowId &&
        row.packageId === module.packageId &&
        row.revision === module.revision,
    )
  })
}

export function rosterRevision({
  modules,
  statuses,
  rows,
  rowAliases,
  presentationAuthority,
  additiveAuthority,
}: Pick<
  ClientModuleListAdditiveResult,
  'modules' | 'statuses' | 'rows' | 'rowAliases' | 'presentationAuthority' | 'additiveAuthority'
>): string {
  return `sha256-${admissionDigest({
    modules,
    statuses,
    rows,
    rowAliases: rowAliases ?? {},
    ...(presentationAuthority === undefined ? {} : { presentationAuthority }),
    ...(additiveAuthority === undefined ? {} : { additiveAuthority }),
  })}`
}

export function withRosterRows(
  roster: ClientModuleListAdditiveResult,
  rows: ClientModuleListAdditiveResult['rows'],
): ClientModuleListAdditiveResult {
  const aliasTargets = new Set(
    rows.filter((row) => row.documentAdmission?.kind !== 'approved-additive').map((row) => row.rowId),
  )
  const rowAliases = Object.fromEntries(
    Object.entries(roster.rowAliases ?? {}).filter(
      ([, target]) => typeof target === 'string' && aliasTargets.has(target),
    ),
  )
  const { rowAliases: _aliases, ...previous } = roster
  const selected = {
    ...previous,
    rows,
    modules: modulesForContributionRows(roster.modules, rows),
    ...(Object.keys(rowAliases).length ? { rowAliases } : {}),
  }
  return { ...selected, revision: rosterRevision(selected) }
}

/** An unpinned legacy session must never inherit current-installation session custom UI rows. */
export function stripUnpinnedSessionUiRows(
  roster: ClientModuleListAdditiveResult,
): ClientModuleListAdditiveResult {
  const rows = roster.rows.filter(
    (row) => row.rendererDataUrl === undefined && !row.intelligentComponents?.length,
  )
  if (rows.length === roster.rows.length) return roster
  const statuses = roster.statuses.filter((status) => rows.some((row) => row.packageId === status.packageId))
  return withRosterRows({ ...roster, statuses }, rows)
}

export function combineContributionRosters(
  current: ClientModuleListAdditiveResult,
  selected: ClientModuleListAdditiveResult,
): ClientModuleListAdditiveResult {
  const profileRows = current.rows.filter(
    (row) => row.binding?.lifetime === 'profile' && !row.rendererDataUrl,
  )
  const historicalRows = selected.rows
    .filter((row) => historicalContribution(row) && !profileRows.some((active) => active.rowId === row.rowId))
    .map((row) => {
      const active = current.rows.find(
        (candidate) => candidate.rowId === row.rowId && candidate.enabled && candidate.phase === 'ready',
      )
      return {
        ...row,
        ...(row.binding
          ? {
              binding: {
                ...row.binding,
                availability: active ? ('active' as const) : ('history-only' as const),
              },
            }
          : {}),
      }
    })
  const rows = [...profileRows, ...historicalRows]
  const modules = [
    ...modulesForContributionRows(current.modules, profileRows),
    ...modulesForContributionRows(selected.modules, historicalRows),
  ]
  const rowAliases = Object.fromEntries(
    Object.entries({ ...selected.rowAliases, ...current.rowAliases }).filter(
      ([source, target]) =>
        !rows.some((row) => row.rowId === source) &&
        rows.some((row) => row.rowId === target && row.documentAdmission?.kind !== 'approved-additive'),
    ),
  )
  const result = {
    ...current,
    rows,
    modules,
    rowAliases,
    statuses: [...current.statuses, ...selected.statuses],
  }
  return result
}

/** Reviewed client declarations retained with an immutable asset snapshot and reprojected on restore. */
export function clientContributionDeclarations(
  client: {
    [K in
      | 'id'
      | 'presentationRoles'
      | 'requiresBackendRows'
      | 'lifetime'
      | 'homeEntries'
      | 'examplePages'
      | 'assets'
      | 'streams']?: ClientContribution[K] | undefined
  },
) {
  return {
    ...(client.id ? { id: client.id } : {}),
    ...(client.presentationRoles ? { presentationRoles: client.presentationRoles } : {}),
    ...(client.requiresBackendRows ? { requiresBackendRows: [...client.requiresBackendRows] } : {}),
    ...(client.lifetime ? { lifetime: client.lifetime } : {}),
    ...(client.homeEntries ? { homeEntries: client.homeEntries } : {}),
    ...(client.examplePages ? { examplePages: client.examplePages } : {}),
    ...(client.assets ? { assets: client.assets } : {}),
    ...(client.streams ? { streams: [...client.streams] } : {}),
  }
}
