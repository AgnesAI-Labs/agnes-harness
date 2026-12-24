import { sha256Hex } from '@agnes/core-common/request/hash'
import type { PresetView } from '@agnes/core-common/step/preset'
import { SessionLogImpl } from '@agnes/core-ledger/log/session-log'
import { type OpenTrackedOptions, openTracked } from '@agnes/core-ledger/reduce/tracker'
import type { SessionStart } from '@agnes/protocol'
import type { KernelOptions, SessionOptions } from './kernel.js'
import type { ContextPorts } from './request/context-history.js'
import { sanitize, UNTRUSTED_RULE_SECTION } from './request/envelope.js'
import { appendToSystemPromptConfig, composeSystemPrompt } from './request/system-prompt.js'

/** Only the trusted Host supplies these functions. No client frame contains a creation row or port. */
export interface ContextSessionOpen {
  pins?: NonNullable<SessionStart['contextPipeline']>
  ports(): ContextPorts
  /** Fits new ports to an in-process child using its parent’s immutable fork point. */
  forChild?(
    workspace: NonNullable<SessionOptions['workspaceIdentity']>,
    boundarySeq: number,
  ): ContextSessionOpen
  provider?(source: import('@agnes/protocol').Provider): import('@agnes/protocol').Provider
}

export function contextSessionPorts(context: ContextSessionOpen | undefined, log: SessionLogImpl) {
  if (!log.contextIdentity) return {}
  if (!context) throw new Error('context history authority is unavailable')
  return context.ports()
}

export async function openContextTracked(
  options: OpenTrackedOptions,
  context: ContextSessionOpen | undefined,
  start: () => Promise<SessionStart>,
  actor: Parameters<SessionLogImpl['append']>[0][number]['actor'],
) {
  const pins = context?.pins
  if (options.existing || !pins || Object.values(pins).every((value) => value === 'legacy'))
    return openTracked(options)
  const [origin] = await options.storage.scan(options.key, { type: 'session/start', order: 'desc', limit: 1 })
  const hasOrigin = (origin?.data as { key?: string } | undefined)?.key === options.key
  const contextStart = hasOrigin
    ? undefined
    : [
        {
          type: 'session/start' as const,
          actor,
          origin: 'system' as const,
          trust: 'trusted' as const,
          data: { ...(await start()), contextPipeline: pins },
        },
      ]
  const existing = await SessionLogImpl.open({
    ...options,
    contextPipeline: pins,
    ...(contextStart ? { contextStart } : {}),
  })
  try {
    return await openTracked({ ...options, existing })
  } catch (error) {
    await existing.abandon()
    throw error
  }
}

// V2 requires its server-authored physical creation row before the tracker can be attached.
export async function contextStartRow(
  key: string,
  so: SessionOptions,
  preset: PresetView,
  loop: NonNullable<SessionStart['loop']>,
  options: KernelOptions,
): Promise<SessionStart> {
  const prompt = so.systemPrompt ?? options.systemPrompt
  let systemPrompt: SessionStart['systemPrompt']
  if (prompt) {
    const base = await prompt.config()
    const config =
      so.systemPromptAppend === undefined ? base : appendToSystemPromptConfig(base, so.systemPromptAppend)
    const provider = prompt.resolve(config.provider)
    const defaults = provider
      .defaults()
      .filter((section) =>
        preset.model.promptSections
          ? preset.model.promptSections.includes(section.id)
          : section.id !== 'minimal-persona' && section.id !== 'minimal-doctrine',
      )
    // The physical v2 origin precedes session-scoped operations. Hash the pinned creation sections.
    const sections = composeSystemPrompt({ config, provider }, defaults)
    systemPrompt = {
      config,
      provider: { id: provider.id, version: provider.version },
      hash: sha256Hex(
        [UNTRUSTED_RULE_SECTION.text, ...sections.map((section) => sanitize(section.text))].join('\n\n'),
      ),
    }
  } else if (so.systemPromptAppend !== undefined) throw new Error('system prompt provider is unavailable')
  let models: ReturnType<KernelOptions['provider']['models']> = []
  try {
    models = options.provider.models()
  } catch {
    /* An unavailable catalogue supplies no selections. */
  }
  const modelSettings = Object.entries(preset.model.route).flatMap(([slot, route]) => {
    const candidates = models.filter((record) => record.route === route)
    const pinned = preset.model.id[slot]
    const model = pinned
      ? candidates.find((record) => record.id === pinned)
      : (candidates.find((record) => record.slot === slot) ?? candidates[0])
    if (!model || !route) return []
    const thinking = preset.model.thinking[slot] ?? model.defaultSettings?.thinking
    const contextWindow = preset.model.contextWindow?.[slot] ?? model.defaultSettings?.contextWindow
    return [
      {
        slot,
        model: model.id,
        route,
        settings: {
          ...(thinking === undefined ? {} : { thinking }),
          ...(contextWindow === undefined ? {} : { contextWindow }),
        },
      },
    ]
  })
  return {
    key,
    loop,
    preset: preset.name,
    resolvedProfileHash: so.resolvedProfileHash,
    agnesVersion: options.agnesVersion ?? '0.0.0',
    ...options.build,
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(preset.permission ? { permission: preset.permission } : {}),
    ...(so.resolvedPresetHash ? { resolvedPresetHash: so.resolvedPresetHash } : {}),
    ...(so.imported ? { imported: so.imported } : {}),
    ...(so.delegation ? { delegation: so.delegation } : {}),
    ...(modelSettings.length ? { modelSettings } : {}),
  }
}
