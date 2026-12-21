import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { SlotName, ThinkingLevel } from '@agnes/protocol'
import type { Session } from '@agnes/sdk'
import {
  accountDefaultModel,
  type ComposerMemory,
  type ComposerModelRef,
  mergeComposerMemory,
  parseComposerMemory,
  resolveNewSessionSelection,
} from '@agnes/sdk/composer-selection'
import { tt } from './locale-extended.js'
import { modelLabel, rememberAccounts } from './model-label.js'

export function readComposerMemoryFile(path: string | undefined): ComposerMemory | undefined {
  if (!path) return undefined
  try {
    return parseComposerMemory(JSON.parse(readFileSync(path, 'utf8')) as unknown)
  } catch {
    return undefined
  }
}

export function writeComposerMemoryFile(path: string | undefined, update: ComposerMemory): void {
  if (!path) return
  try {
    const next = mergeComposerMemory(readComposerMemoryFile(path), update)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(next)}\n`, { mode: 0o600 })
    chmodSync(path, 0o600)
  } catch {
    // The session change already succeeded. A preference file must not fail the command.
  }
}

export type ExplicitFreshSessionModel = {
  slot: SlotName
  route: string
  model: string
  thinking?: ThinkingLevel
}

export type InheritedFreshSession = { modelId?: string; notice?: string }

export type InheritFreshSessionOptions = {
  /** True leaves the model the session already established untouched and inherits only the permission memory. */
  preserveModel?: boolean
}

export async function inheritFreshSession(
  session: Session,
  path: string | undefined,
  explicit?: ExplicitFreshSessionModel,
  locale = 'en',
  options: InheritFreshSessionOptions = {},
): Promise<InheritedFreshSession> {
  const applyModel = !options.preserveModel
  if (explicit && applyModel) {
    await session.setModel(explicit)
    writeComposerMemoryFile(path, {
      model: {
        route: explicit.route,
        id: explicit.model,
        ...(explicit.thinking ? { thinking: explicit.thinking } : {}),
      },
    })
  }
  const explicitResult = (): InheritedFreshSession =>
    explicit && applyModel ? { modelId: explicit.model } : {}
  if (!path) return explicitResult()
  try {
    const remembered = readComposerMemoryFile(path)
    const listed = (await session.client.apis()).profile.models ?? []
    const models: ComposerModelRef[] = listed.map(({ route, id }) => ({ route, id }))
    const snapshot = await session.client.config.get()
    const labels = rememberAccounts(session.client, snapshot.accounts)
    const accountDefault = accountDefaultModel(models, snapshot.provider)
    const resolved = resolveNewSessionSelection({
      remembered,
      models,
      ...(accountDefault ? { accountDefault } : {}),
    })
    const model = applyModel
      ? explicit
        ? { route: explicit.route, id: explicit.model }
        : resolved.model
      : undefined
    if (!explicit && model)
      await session.setModel({
        slot: 'primary',
        route: model.route,
        model: model.id,
        ...(model.thinking ? { thinking: model.thinking } : {}),
      })
    if (resolved.permission === 'full') await session.setYolo(true)
    const notice = [
      model
        ? `${modelLabel(labels, model.route, model.id)}${model.thinking ? ` · ${model.thinking}` : ''}`
        : undefined,
      resolved.permission === 'full' ? tt('memory.permissionFull', locale) : undefined,
    ]
      .filter((part) => part !== undefined)
      .join(' · ')
    return {
      ...(model ? { modelId: model.id } : {}),
      ...(notice ? { notice: tt('memory.noticePrefix', locale, { notice }) } : {}),
    }
  } catch {
    return explicitResult()
  }
}
