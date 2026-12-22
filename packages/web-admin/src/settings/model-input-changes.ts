import type { ConfigAccount, ConfigModel, ConfigSnapshot } from '@agnes/protocol'

export function modelInputChanges(
  drafts: { models(rows: ConfigModel[]): ConfigModel[]; declarations(rows: ConfigModel[]): ConfigModel[] },
  chosen: ConfigModel[] | undefined,
  tested: { models: ConfigModel[] } | undefined,
) {
  if (chosen) return { models: drafts.models(chosen) }
  const models = drafts.declarations(tested?.models ?? [])
  return models.length ? { models } : {}
}

export function installedKeyRejected(error: unknown, draftKey: string | undefined, installed: boolean) {
  return !draftKey && installed && (error as { code?: string } | null)?.code === 'CONFIG_CREDENTIAL_REJECTED'
}

export function sameCatalogueConnection(
  account: ConfigAccount | undefined,
  provider: string,
  auth: string,
  endpoint: string,
  draftKey: string,
) {
  return (
    !!account &&
    account.providerId === provider &&
    account.authType === auth &&
    account.baseUrl.replace(/\/$/, '') === endpoint.trim().replace(/\/$/, '') &&
    !draftKey
  )
}

export function savedAccountProvider(
  configuration: ConfigSnapshot | undefined,
  row: ConfigAccount | undefined,
) {
  return configuration?.accounts !== undefined
    ? row
      ? {
          id: row.providerId,
          model: row.model,
          baseUrl: row.baseUrl,
          credentialConfigured: row.credentialConfigured,
          authType: row.authType,
        }
      : undefined
    : configuration?.provider
}
