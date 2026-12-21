import { createHash } from 'node:crypto'
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConfigModel } from '@agnes/protocol'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  type ModelRole,
  readModelConfiguration,
  writeModelConfiguration,
} from '../src/configuration-model-storage.js'
import { atomicWrite } from '../src/configuration-storage.js'

let root: string
let path: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'agh-model-storage-'))
  path = join(root, 'configuration.json')
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const chat = { id: 'chat', name: 'Chat' }
const catalogue = { id: 'listed', accountId: 'main', models: [chat] }
const relay = { id: 'endpoint', accountId: 'relay', models: [chat] }
const modelRole: ModelRole = (id) =>
  id === relay.id ? 'compatible' : id === 'audio' ? 'payload-only' : 'catalogue'
const state = { version: 2, revision: 1, accounts: [catalogue] }
const preferences = {
  modelSelection: ['chat', 'offline'],
  modelOverrides: [{ id: 'offline', name: 'Alias', maxTokens: 4000 }],
}
const read = async (file: string) => JSON.parse(await readFile(file, 'utf8'))
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

it('keeps catalogue preferences without a live model or any per-model extras, only for the matching primary', async () => {
  const saved = { ...state, accounts: [{ ...catalogue, ...preferences }] }
  await writeModelConfiguration(path, saved, modelRole)
  expect(await read(path)).toEqual(state)
  expect(await readModelConfiguration(path, modelRole)).toEqual(saved)

  // Editing in place breaks the hash. Replacing with identical bytes breaks the witness.
  const changed = { ...state, accounts: [{ ...catalogue, models: [{ ...chat, name: 'Edited' }] }] }
  await writeFile(path, JSON.stringify(changed))
  expect(await readModelConfiguration(path, modelRole)).toEqual(changed)
  await atomicWrite(path, JSON.stringify(state))
  expect(await readModelConfiguration(path, modelRole)).toEqual(state)
})

it('lets a v2 reader resave compatible rows and reopen without reviving discarded preferences', async () => {
  const base = { ...chat, contextWindow: 128000, defaultSettings: { contextWindow: 64000 } }
  const other = { id: 'other', name: 'Other' }
  const models: ConfigModel[] = [
    {
      ...base,
      input: ['text'],
      inputUserOverride: true,
      thinkingEfforts: { high: 'deep' },
      defaultSettings: { ...base.defaultSettings, thinking: 'high' },
    },
    { ...other, reasoning: true, thinkingLevelMap: { low: 'light' }, defaultSettings: { thinking: 'low' } },
    { id: 'off', name: 'Off', reasoning: false, thinkingEfforts: false },
  ]
  const saved = {
    ...state,
    accounts: [
      { ...catalogue, ...preferences },
      { ...relay, models },
    ],
  }
  await writeModelConfiguration(path, saved, modelRole)
  expect(await readModelConfiguration(path, modelRole)).toEqual(saved)

  // Frozen v2 projection. Its account decoder requires exact keys and its compatible
  // save rejects reasoning declarations. Only the old fields survive a rewrite.
  const primary = await read(path)
  expect(primary).toEqual({
    ...state,
    accounts: [
      catalogue,
      { ...relay, models: [{ ...base, input: ['text'] }, other, { id: 'off', name: 'Off' }] },
    ],
  })
  const side = await read(`${path}.models-1`)
  expect(side.hash).toBe(hash(primary))
  const extras: { account: string; model: string; fields: Partial<ConfigModel> }[] = []
  for (const { account, model, fields } of side.extras) {
    expect(account).toBe('relay')
    expect(
      Object.keys(fields).every((key) =>
        ['inputUserOverride', 'mediaCapabilities', 'mediaWire', 'name'].includes(key),
      ),
    ).toBe(true)
    if (Object.keys(fields).length) extras.push({ account, model, fields })
  }
  expect(extras).toEqual([{ account: 'relay', model: 'chat', fields: { inputUserOverride: true } }])
  primary.revision++
  await atomicWrite(path, JSON.stringify(primary), async (temporary) => {
    await link(temporary, `${path}.models-0.primary`)
    await atomicWrite(`${path}.models-0`, JSON.stringify({ hash: hash(primary), extras }))
  })
  primary.accounts[1].models[0].inputUserOverride = true
  expect(await readModelConfiguration(path, modelRole)).toEqual(primary)
})

it('reads legacy inline compatible reasoning and keeps catalogue reasoning inline on upgrade', async () => {
  const models = [{ ...chat, thinkingEfforts: { high: 'deep' } }]
  const legacy = {
    ...state,
    accounts: [
      { ...relay, models },
      { ...catalogue, models },
    ],
  }
  await writeFile(path, JSON.stringify(legacy))
  expect(await readModelConfiguration(path, modelRole)).toEqual(legacy)
  await writeModelConfiguration(path, legacy, modelRole)
  expect((await read(path)).accounts).toEqual([relay, { ...catalogue, models }])
  expect(await readModelConfiguration(path, modelRole)).toEqual(legacy)
})

it('refuses invalid preference writes and corrupt metadata for the published revision', async () => {
  const saved = { ...state, accounts: [{ ...catalogue, ...preferences }] }
  await writeModelConfiguration(path, saved, modelRole)
  const file = `${path}.models-1`
  const side = await read(file)
  // Bypass attempts must fail before a matching side can overwrite the injected values.
  for (const injected of [{ modelSelection: ['chat'] }, { modelOverrides: [] }]) {
    const primary = { ...state, accounts: [{ ...catalogue, ...injected }] }
    await writeFile(path, JSON.stringify(primary))
    await writeFile(file, JSON.stringify({ ...side, hash: hash(primary) }))
    await expect(readModelConfiguration(path, modelRole)).rejects.toMatchObject({
      code: 'CONFIG_INVALID_STATE',
    })
    await rm(file)
    await expect(readModelConfiguration(path, modelRole)).rejects.toMatchObject({
      code: 'CONFIG_INVALID_STATE',
    })
  }
  await writeFile(path, JSON.stringify(state))
  await writeFile(file, JSON.stringify(side))
  const ids = Array.from({ length: 4097 }, (_, i) => String(i))
  for (const invalid of [
    { modelSelection: [] },
    { modelSelection: ['chat', 'chat'] },
    { modelSelection: ['bad id'] },
    { modelSelection: ['x'.repeat(257)] },
    { modelSelection: ids },
    { modelOverrides: [chat, chat] },
    { modelOverrides: [{ ...chat, maxTokens: 0 }] },
    { modelOverrides: ids.map((id) => ({ id, name: id })) },
  ]) {
    const accounts = [{ ...catalogue, ...invalid }]
    await expect(writeModelConfiguration(path, { ...saved, accounts }, modelRole)).rejects.toMatchObject({
      code: 'CONFIG_INVALID_INPUT',
    })
  }
  expect(await readModelConfiguration(path, modelRole)).toEqual(saved)
  const row = { account: 'main', ...preferences }
  for (const value of [
    null,
    [row, row],
    [{ ...row, account: 'missing' }],
    [{ ...row, modelSelection: 'chat' }],
    [{ ...row, modelSelection: [42] }],
    [{ ...row, modelOverrides: [{ id: 'chat' }] }],
    [{ ...row, modelOverrides: [{ ...chat, thinkingEfforts: {} }] }],
  ]) {
    await writeFile(file, JSON.stringify({ ...side, catalogue: value }))
    await expect(readModelConfiguration(path, modelRole)).rejects.toMatchObject({
      code: 'CONFIG_INVALID_STATE',
    })
  }
})

it('rejects preferences on declared accounts and prevents arbitrary fields in reasoning metadata', async () => {
  for (const id of ['endpoint', 'audio']) {
    const accounts = [{ ...relay, id, ...preferences }]
    await expect(writeModelConfiguration(path, { ...state, accounts }, modelRole)).rejects.toMatchObject({
      code: 'CONFIG_INVALID_INPUT',
    })
  }
  const models = [{ ...chat, thinkingEfforts: false as const }]
  await writeModelConfiguration(path, { ...state, accounts: [{ ...relay, models }, catalogue] }, modelRole)
  const file = `${path}.models-1`
  const side = await read(file)
  const extra = side.extras[0]
  await writeFile(file, JSON.stringify({ ...side, catalogue: [{ account: 'relay', ...preferences }] }))
  await expect(readModelConfiguration(path, modelRole)).rejects.toMatchObject({
    code: 'CONFIG_INVALID_STATE',
  })
  for (const invalid of [
    { ...extra, account: 'main' },
    { ...extra, model: 'absent' },
    { ...extra, compatibleReasoning: { id: 'injected' } },
    { ...extra, compatibleReasoning: { thinkingEfforts: false, thinking: 'low' } },
    { ...extra, compatibleReasoning: { thinkingLevelMap: {} } },
  ]) {
    await writeFile(file, JSON.stringify({ ...side, extras: [invalid] }))
    await expect(readModelConfiguration(path, modelRole)).rejects.toMatchObject({
      code: 'CONFIG_INVALID_STATE',
    })
  }
})
