import type { ApplicationState, AppServerParams, ClientModuleListAdditiveResult } from '@agnes/protocol'
import { type Client, JsonRpcError } from '@agnes/sdk/browser'
import { ADMIN_FEATURES } from '@agnes/web-admin/admin/plugins/types'
import { requirePresentationReload } from '../app-notices.js'
import { projectApplication } from '../application.js'
import type { ClaimResolver } from '../client-modules/boot.js'
import { readyRosterModules } from '../client-modules/reconcile/roster.js'
import type { RosterSource } from '../client-modules/reconcile.js'
import { measurePreparation } from '../preparation-timing.js'

/** The workbench receives execution authority only from its selected backend's current roster. */
export function createBrowserClientRoster(
  client: Pick<Client, 'initialize'> & {
    clientModules: Pick<Client['clientModules'], 'list' | 'listAdditive'>
    request(
      method: '_agnes/v1/applications.get',
      params: AppServerParams<'_agnes/v1/applications.get'>,
    ): Promise<ApplicationState>
  },
  scope: () => { profile: string; sessionId: string | undefined; generation: number },
) {
  const listeners = new Set<() => void>()
  const extIds = new Map<string, string[]>()
  let online = false
  let connectionEpoch = 0
  // Each adapter owns one selected backend and transport. A reconnect must negotiate again.
  let legacyEpoch: number | undefined

  async function list(profile: string, sessionId: string | undefined) {
    const epoch = connectionEpoch
    const { features } = await client.initialize()
    if (!online || epoch !== connectionEpoch || scope().profile !== profile)
      throw new Error('Client module roster unavailable')
    if (legacyEpoch !== epoch && features?.includes(ADMIN_FEATURES.additiveUi) !== false) {
      try {
        const roster: ClientModuleListAdditiveResult = await client.clientModules.listAdditive(
          profile,
          sessionId,
        )
        if (
          !Array.isArray(roster.rows) ||
          !Array.isArray(roster.statuses) ||
          typeof roster.revision !== 'string'
        )
          throw new Error('Incomplete client module roster')
        return { roster, additive: true }
      } catch (error) {
        if (
          !(error instanceof JsonRpcError) ||
          error.code !== -32601 ||
          error.data.code !== 'METHOD_NOT_FOUND' ||
          !online ||
          epoch !== connectionEpoch ||
          scope().profile !== profile
        )
          throw error
        legacyEpoch = epoch
      }
    }
    const roster: ClientModuleListAdditiveResult = await client.clientModules.list(profile, sessionId)
    return { roster, additive: false }
  }
  const source: RosterSource = {
    available: () => online && Boolean(scope().profile),
    identity() {
      const { profile, sessionId, generation } = scope()
      return JSON.stringify([profile, sessionId, generation, connectionEpoch])
    },
    reloadRequired: requirePresentationReload,
    commit(roster) {
      projectApplication(roster.application)
      extIds.clear()
      for (const mod of roster.modules)
        if (mod.rowId && mod.documentAdmission.kind !== 'approved-additive') extIds.set(mod.rowId, mod.extIds)
      for (const listener of listeners) listener()
    },
    async list() {
      const { profile, sessionId } = scope()
      if (!profile) return { revision: '', modules: [], statuses: [], additiveUnavailable: 'unavailable' }
      if (!online) throw new Error('Client module roster unavailable')
      const [{ roster, additive }, application] = await Promise.all([
        measurePreparation('client_roster', () => list(profile, sessionId)),
        measurePreparation('application', () =>
          client.request('_agnes/v1/applications.get', { profile }),
        ).catch(() => undefined),
      ])
      // Keep the two observations independent. Only presentation depends on the application revision.
      const rows = roster.rows ?? []
      const modules = readyRosterModules(rows, profile).filter(({ documentAdmission }) => {
        if (documentAdmission.kind === 'approved-additive') return additive
        return (
          documentAdmission.kind === 'release' ||
          application === undefined ||
          documentAdmission.presentationRevision === application.revision
        )
      })
      const additiveUnavailable =
        roster.additiveAuthority !== undefined ||
        rows.some(
          ({ documentAdmission }) =>
            documentAdmission !== undefined &&
            !['release', 'approved-presentation', 'approved-additive'].includes(documentAdmission.kind),
        ) ||
        rows.filter((row) => row.documentAdmission?.kind === 'approved-additive').length !==
          modules.filter((row) => row.documentAdmission.kind === 'approved-additive').length
      const presentationUnavailable =
        roster.presentationAuthority === 'unavailable'
          ? 'roster'
          : application === undefined
            ? 'application'
            : undefined
      return {
        ...(presentationUnavailable ? { presentationUnavailable } : {}),
        ...(!additive
          ? { additiveUnavailable: 'unsupported' as const }
          : additiveUnavailable
            ? { additiveUnavailable: 'unavailable' as const }
            : {}),
        ...(application && modules.some((mod) => mod.documentAdmission.kind !== 'approved-additive')
          ? { application }
          : {}),
        revision: roster.revision,
        modules,
        statuses: roster.statuses,
        ...(roster.rowAliases === undefined ? {} : { rowAliases: roster.rowAliases }),
      }
    },
  }
  const claim: ClaimResolver = (entry, extId) =>
    entry.owner !== undefined && (extIds.get(entry.owner)?.includes(extId) ?? false)
  return {
    source,
    claim,
    setOnline(value: boolean): boolean {
      if (value === online) return false
      online = value
      connectionEpoch++
      if (!online) for (const listener of listeners) listener()
      return true
    },
    presentation: {
      async listComponents(sessionId: string) {
        const { profile, generation } = scope()
        if (!profile || !online) return []
        const epoch = connectionEpoch
        const { rows } = await client.clientModules.list(profile, sessionId)
        const current = scope()
        if (profile !== current.profile || generation !== current.generation || epoch !== connectionEpoch)
          return []
        return (rows ?? []).filter((row) => row.binding?.profileId === profile)
      },
      subscribeComponents(listener: () => void) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
  }
}
