import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { link, lstat, open, rm } from 'node:fs/promises'
import type { ConfigModel } from '@agnes/protocol'
import { ConfigurationError } from './configuration-error.js'
import { normalizeConfigModel } from './configuration-models.js'
import { atomicWrite, MAX_CONFIG_BYTES, readJsonFile } from './configuration-storage.js'

type Preferences = { modelSelection?: string[]; modelOverrides?: ConfigModel[] }
export type ModelRole = (providerId: string) => 'catalogue' | 'compatible' | 'payload-only'
type State = {
  revision: number
  accounts: ({ id: string; accountId: string; models: ConfigModel[] } & Preferences)[]
}
export const MAX_MODELS = 4096
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const sidePath = (path: string, revision: number) => path + '.models-' + (revision % 2)

function preferences(value: Record<string, unknown>, invalid: () => ConfigurationError): Preferences {
  const { modelSelection, modelOverrides } = value
  if (modelSelection === undefined && modelOverrides === undefined) throw invalid()
  const result: Preferences = {}
  // A temporary omission from the live catalogue must not erase a selection or an alias.
  if (modelSelection !== undefined) {
    if (
      !Array.isArray(modelSelection) ||
      !modelSelection.length ||
      modelSelection.length > MAX_MODELS ||
      new Set(modelSelection).size !== modelSelection.length
    )
      throw invalid()
    for (const id of modelSelection)
      if (typeof id !== 'string' || !/^[^\p{Cc}\p{Z}\s]{1,256}$/u.test(id)) throw invalid()
    result.modelSelection = modelSelection
  }
  if (modelOverrides !== undefined) {
    if (!Array.isArray(modelOverrides) || modelOverrides.length > MAX_MODELS) throw invalid()
    const ids = new Set<string>()
    result.modelOverrides = []
    for (const row of modelOverrides) {
      const model = normalizeConfigModel(row)
      if (!model || ids.has(model.id)) throw invalid()
      ids.add(model.id)
      result.modelOverrides.push(model)
    }
  }
  return result
}

// The old compatible writer refuses reasoning declarations. Move just those properties
// off the primary copy, leaving a context budget that old versions can still edit.
function takeReasoning(row: ConfigModel) {
  const { reasoning, thinkingEfforts, thinkingLevelMap } = row
  const thinking = row.defaultSettings?.thinking
  if (
    reasoning === undefined &&
    thinkingEfforts === undefined &&
    thinkingLevelMap === undefined &&
    thinking === undefined
  )
    return undefined
  if (!normalizeConfigModel(row)) throw new ConfigurationError('CONFIG_INVALID_INPUT')
  delete row.reasoning
  delete row.thinkingEfforts
  delete row.thinkingLevelMap
  if (thinking !== undefined) {
    const contextWindow = row.defaultSettings?.contextWindow
    if (contextWindow === undefined) delete row.defaultSettings
    else row.defaultSettings = { contextWindow }
  }
  return { reasoning, thinkingEfforts, thinkingLevelMap, thinking }
}

// Prepare the inactive generation under the profile writer lock. The atomic rename of
// configuration.json commits both files. Failed writes leave the preceding pair readable.
export async function writeModelConfiguration(path: string, state: State, modelRole: ModelRole) {
  const invalid = () => new ConfigurationError('CONFIG_INVALID_INPUT')
  // The merged list can exceed the decoder limit even when each source fits.
  if (state.accounts.some(({ models }) => !models.length || models.length > MAX_MODELS)) throw invalid()
  if (Buffer.byteLength(JSON.stringify(state)) + 1 > MAX_CONFIG_BYTES) throw invalid()
  const extras: {
    account: string
    model: string
    fields: Partial<ConfigModel>
    limitsUserOverride?: true
    compatibleReasoning?: ReturnType<typeof takeReasoning>
  }[] = []
  const catalogue: (Preferences & { account: string })[] = []
  const accounts = state.accounts.map(({ modelSelection, modelOverrides, ...account }) => {
    const role = modelRole(account.id)
    if (modelSelection !== undefined || modelOverrides !== undefined) {
      if (role !== 'catalogue') throw invalid()
      catalogue.push({
        account: account.accountId,
        ...preferences({ modelSelection, modelOverrides }, invalid),
      })
    }
    return {
      ...account,
      models: account.models.map(
        ({ inputUserOverride, limitsUserOverride, mediaCapabilities, mediaWire, ...row }) => {
          const fields = {
            ...(inputUserOverride === undefined ? {} : { inputUserOverride }),
            ...(mediaCapabilities === undefined ? {} : { mediaCapabilities }),
            ...(mediaWire === undefined ? {} : { mediaWire }),
            ...(row.name.length > 256 ? { name: row.name } : {}),
          }
          // Old readers validate field names but ignore extra envelope metadata. The primary
          // keeps its numeric limits so downgrading preserves this explicit capacity.
          const compatibleReasoning = role === 'compatible' ? takeReasoning(row) : undefined
          if (limitsUserOverride || compatibleReasoning || Object.keys(fields).length)
            extras.push({
              account: account.accountId,
              model: row.id,
              fields,
              compatibleReasoning,
              ...(limitsUserOverride ? { limitsUserOverride } : {}),
            })
          if (fields.name) row.name = [...row.name].slice(0, 128).join('')
          return row
        },
      ),
    }
  })
  const primary = { ...state, accounts }
  const side = JSON.stringify({ hash: hash(primary), extras, ...(catalogue.length ? { catalogue } : {}) })
  if (Buffer.byteLength(side) > MAX_CONFIG_BYTES) throw invalid()
  const metadata = sidePath(path, state.revision)
  const witness = metadata + '.primary'
  const discard = async () => {
    await rm(metadata, { force: true })
    await rm(witness, { force: true })
  }
  try {
    await atomicWrite(path, JSON.stringify(primary) + '\n', async (temporary) => {
      await discard()
      if (!extras.length && !catalogue.length) return
      // This link pins the staged inode across a crash and prevents reuse of its identity.
      await link(temporary, witness)
      if (!(await lstat(witness, { bigint: true })).ino) throw new ConfigurationError('CONFIG_PERSIST_FAILED')
      await atomicWrite(metadata, side)
    })
  } catch (error) {
    // The active revision uses the other slot. Readers also verify the witness after an abrupt exit.
    await (async () => {
      const staged = await optionalStat(witness)
      // A directory flush may fail after rename. Keep metadata for a primary already published.
      if (!staged || !sameFile(staged, await optionalStat(path))) await discard()
    })().catch(() => undefined)
    throw error
  }
}

async function optionalStat(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new ConfigurationError('CONFIG_INVALID_STATE', path)
  }
}

const sameFile = (a: BigIntStats, b: BigIntStats | undefined) =>
  a.ino !== 0n && a.ino === b?.ino && a.dev === b.dev

export async function readModelConfiguration(
  path: string,
  modelRole: ModelRole,
  retry = true,
): Promise<unknown> {
  const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw new ConfigurationError('CONFIG_INVALID_STATE', path)
  })
  if (!handle) return undefined
  try {
    const primary = await readJsonFile(path, handle)
    if (!object(primary) || primary.version !== 2) return primary
    // Only validated auxiliary preferences may reach the account decoder, even without a witness.
    if (
      Array.isArray(primary.accounts) &&
      primary.accounts.some((row) => object(row) && ('modelSelection' in row || 'modelOverrides' in row))
    )
      throw new ConfigurationError('CONFIG_INVALID_STATE', path)
    if (!Number.isSafeInteger(primary.revision)) return primary
    const metadata = sidePath(path, Number(primary.revision))
    const file = await handle.stat({ bigint: true })
    // Sample metadata before its witness, while the descriptor pins the primary we actually read.
    const side = await readJsonFile(metadata)
    if (side !== undefined && sameFile(file, await optionalStat(metadata + '.primary')))
      return restoreModelFields(path, primary, side, modelRole)
    if (sameFile(file, await optionalStat(path)) || file.ino === 0n) return primary
    if (retry) return readModelConfiguration(path, modelRole, false)
    throw new ConfigurationError('CONFIG_REVISION_CONFLICT')
  } finally {
    await handle.close()
  }
}

function restoreModelFields(
  path: string,
  primary: Record<string, unknown>,
  side: unknown,
  modelRole: ModelRole,
) {
  const invalid = () => new ConfigurationError('CONFIG_INVALID_STATE', path)
  if (!object(side) || typeof side.hash !== 'string' || !Array.isArray(side.extras)) throw invalid()
  if (side.hash !== hash(primary)) return primary
  if (!Array.isArray(primary.accounts)) throw invalid()
  const accounts = new Map<string, Record<string, unknown>>()
  const models = new Map<string, Record<string, unknown>>()
  for (const account of primary.accounts) {
    if (
      !object(account) ||
      !Array.isArray(account.models) ||
      typeof account.accountId !== 'string' ||
      accounts.has(account.accountId)
    )
      throw invalid()
    accounts.set(account.accountId, account)
    for (const model of account.models) {
      if (!object(model)) throw invalid()
      models.set(JSON.stringify([account.accountId, model.id]), model)
    }
  }
  for (const extra of side.extras) {
    if (
      !object(extra) ||
      !object(extra.fields) ||
      (extra.limitsUserOverride !== undefined && extra.limitsUserOverride !== true) ||
      !Object.keys(extra.fields).every((key) =>
        ['inputUserOverride', 'mediaCapabilities', 'mediaWire', 'name'].includes(key),
      )
    )
      throw invalid()
    const key = JSON.stringify([extra.account, extra.model])
    const model = models.get(key)
    if (!model) throw invalid()
    Object.assign(model, extra.fields)
    if (extra.limitsUserOverride) model.limitsUserOverride = true
    if (extra.compatibleReasoning !== undefined) {
      const data = extra.compatibleReasoning
      const provider = typeof extra.account === 'string' ? accounts.get(extra.account)?.id : undefined
      if (
        typeof provider !== 'string' ||
        modelRole(provider) !== 'compatible' ||
        !object(data) ||
        !Object.keys(data).length ||
        Object.keys(data).some(
          (key) => !['reasoning', 'thinkingEfforts', 'thinkingLevelMap', 'thinking'].includes(key),
        )
      )
        throw invalid()
      const { thinking, ...fields } = data
      Object.assign(model, fields)
      if (thinking !== undefined) {
        if (model.defaultSettings !== undefined && !object(model.defaultSettings)) throw invalid()
        model.defaultSettings = { ...model.defaultSettings, thinking }
      }
      if (!normalizeConfigModel(model)) throw invalid()
    }
    models.delete(key)
  }
  if (side.catalogue !== undefined) {
    if (!Array.isArray(side.catalogue) || side.catalogue.length > accounts.size) throw invalid()
    for (const row of side.catalogue) {
      if (
        !object(row) ||
        typeof row.account !== 'string' ||
        Object.keys(row).some((key) => !['account', 'modelSelection', 'modelOverrides'].includes(key))
      )
        throw invalid()
      const account = accounts.get(row.account)
      if (!account || typeof account.id !== 'string' || modelRole(account.id) !== 'catalogue') throw invalid()
      Object.assign(account, preferences(row, invalid))
      accounts.delete(row.account)
    }
  }
  return primary
}
