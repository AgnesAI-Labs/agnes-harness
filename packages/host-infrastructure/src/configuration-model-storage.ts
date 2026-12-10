import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { link, lstat, open, rm } from 'node:fs/promises'
import type { ConfigModel } from '@agnes/protocol'
import { ConfigurationError } from './configuration-error.js'
import { atomicWrite, MAX_CONFIG_BYTES, readJsonFile } from './configuration-storage.js'

type State = { revision: number; accounts: { accountId: string; models: ConfigModel[] }[] }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const sidePath = (path: string, revision: number) => path + '.models-' + (revision % 2)

// Prepare the inactive generation under the profile writer lock. The atomic rename of
// configuration.json commits both files. Failed writes leave the preceding pair readable.
export async function writeModelConfiguration(path: string, state: State) {
  if (Buffer.byteLength(JSON.stringify(state)) + 1 > MAX_CONFIG_BYTES)
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  const extras: {
    account: string
    model: string
    fields: Partial<ConfigModel>
    limitsUserOverride?: true
  }[] = []
  const accounts = state.accounts.map((account) => ({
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
        if (limitsUserOverride || Object.keys(fields).length)
          extras.push({
            account: account.accountId,
            model: row.id,
            fields,
            ...(limitsUserOverride ? { limitsUserOverride } : {}),
          })
        if (fields.name) row.name = [...row.name].slice(0, 128).join('')
        return row
      },
    ),
  }))
  const primary = { ...state, accounts }
  const side = JSON.stringify({ hash: hash(primary), extras })
  if (Buffer.byteLength(side) > MAX_CONFIG_BYTES) throw new ConfigurationError('CONFIG_INVALID_INPUT')
  const metadata = sidePath(path, state.revision)
  const witness = metadata + '.primary'
  const discard = async () => {
    await rm(metadata, { force: true })
    await rm(witness, { force: true })
  }
  try {
    await atomicWrite(path, JSON.stringify(primary) + '\n', async (temporary) => {
      await discard()
      if (!extras.length) return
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

export async function readModelConfiguration(path: string, retry = true): Promise<unknown> {
  const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw new ConfigurationError('CONFIG_INVALID_STATE', path)
  })
  if (!handle) return undefined
  try {
    const primary = await readJsonFile(path, handle)
    if (!object(primary) || primary.version !== 2 || !Number.isSafeInteger(primary.revision)) return primary
    const metadata = sidePath(path, Number(primary.revision))
    const file = await handle.stat({ bigint: true })
    // Sample metadata before its witness, while the descriptor pins the primary we actually read.
    const side = await readJsonFile(metadata)
    if (side !== undefined && sameFile(file, await optionalStat(metadata + '.primary')))
      return restoreModelFields(path, primary, side)
    if (sameFile(file, await optionalStat(path)) || file.ino === 0n) return primary
    if (retry) return readModelConfiguration(path, false)
    throw new ConfigurationError('CONFIG_REVISION_CONFLICT')
  } finally {
    await handle.close()
  }
}

function restoreModelFields(path: string, primary: Record<string, unknown>, side: unknown) {
  const invalid = () => new ConfigurationError('CONFIG_INVALID_STATE', path)
  if (!object(side) || typeof side.hash !== 'string' || !Array.isArray(side.extras)) throw invalid()
  if (side.hash !== hash(primary)) return primary
  if (!Array.isArray(primary.accounts)) throw invalid()
  const models = new Map<string, Record<string, unknown>>()
  for (const account of primary.accounts) {
    if (!object(account) || !Array.isArray(account.models)) throw invalid()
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
    models.delete(key)
  }
  return primary
}
