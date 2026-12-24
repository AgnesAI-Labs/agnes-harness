import { readdirSync, readFileSync } from 'node:fs'
import { resolvePreset } from '@agnes/host-common/presets/resolve'
import type { PresetDoc } from '@agnes/host-common/presets/types'
import { validatePreset } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const dirs = ['../../base/presets/', '../../code/presets/'].map((p) => new URL(p, import.meta.url))
const docs: Record<string, PresetDoc> = Object.fromEntries(
  dirs.flatMap((dir) =>
    readdirSync(dir)
      .filter((name) => name.endsWith('.yaml'))
      .map((name) => {
        const doc = parse(readFileSync(new URL(name, dir), 'utf8')) as PresetDoc
        return [doc.name, doc] as const
      }),
  ),
)
/** Merged documents of every recipe captured on the code before the permission split. */
const golden = JSON.parse(
  readFileSync(new URL('./fixtures/preset-legacy-merged.json', import.meta.url), 'utf8'),
) as Record<string, { hash: string; doc: PresetDoc }>

/** An explicit default policy and an absent policy select the same provider. */
const withoutDefaultPolicy = (doc: PresetDoc): PresetDoc => {
  const copy = structuredClone(doc) as PresetDoc & { providers?: Record<string, { provider?: string }> }
  if (copy.providers?.['tool-policy']?.provider === 'default') {
    delete copy.providers['tool-policy']
    if (Object.keys(copy.providers).length === 0) delete copy.providers
  }
  return copy
}

/** The bench switches of the leaderboard recipe, in the order its file lists them. */
const BENCH_SWITCHES = [
  'closed-book',
  'leave-background-running',
  'no-untrusted-envelope',
  'plain-shell-args',
  'spec-fidelity-2',
]

describe('permission overlays preserve real recipe documents', () => {
  const names = Object.keys(golden).filter((name) => name !== 'base')

  it.each(names)('%s preserves the legacy document except for explicit product revisions', (name) => {
    const resolved = resolvePreset(name, docs)
    const expected = golden[name]!.doc
    // minimal sat on L0 with allow; it now takes the permission's L1. That is the one intended change.
    const intended =
      name === 'minimal' ? { sandbox: { level: 'L1', on_unavailable: 'allow-if-unimplemented' } } : {}
    const want = withoutDefaultPolicy(expected) as Record<string, unknown>
    const got = withoutDefaultPolicy(resolved.doc) as Record<string, unknown>
    if (name !== 'minimal-rl') {
      // The default permission's overlay now states the Windows write mode, which the legacy document
      // predates. Check it is the one added field, then compare the rest as before.
      const sandbox = got.sandbox as Record<string, unknown>
      expect(sandbox.windows_mode).toBe('write-restricted')
      delete sandbox.windows_mode
      // job_output waits up to five minutes, so base gives it a limit that leaves room after the wait.
      const timeouts = (got.tools as { timeouts: Record<string, number> }).timeouts
      expect(timeouts.job_output).toBe(310_000)
      delete timeouts.job_output
      // Media generation gives its two tools their own limits: an image may take three minutes,
      // a video fifteen.
      expect(timeouts.generate_image).toBe(180_000)
      expect(timeouts.generate_video).toBe(900_000)
      delete timeouts.generate_image
      delete timeouts.generate_video
      // Parallel subagent orchestration raised the standard/base fan-out cap from 4 to 16.
      const subagent = got.subagent as { max_fan_out?: number } | undefined
      const wantSubagent = want.subagent as { max_fan_out?: number } | undefined
      if (wantSubagent?.max_fan_out === 4 && subagent?.max_fan_out === 16) subagent.max_fan_out = 4
    }
    if (name !== 'minimal-rl') {
      // Compaction now follows primary; tool discovery is a prompt section and UI has a guide.
      // Transform only these reviewed fields, then compare the complete document as before.
      const model = want.model as { route: Record<string, unknown>; prompt_sections: string[] }
      expect(model.route.compaction).toEqual({ route: 'default', model: 'default' })
      delete model.route.compaction
      const environment = model.prompt_sections.indexOf('environment')
      expect(environment).toBeGreaterThanOrEqual(0)
      model.prompt_sections.splice(environment + 1, 0, 'tools-available')
      // The check before a delivery: after the working rules, in the recipes that write files.
      const rules = model.prompt_sections.indexOf('coding-doctrine')
      if (name === 'standard' || name === 'claw' || name === 'standard-windows')
        model.prompt_sections.splice(rules + 1, 0, 'delivery-check')
      if (name === 'ptc')
        model.prompt_sections.splice(model.prompt_sections.indexOf('code-doctrine'), 0, 'delivery-check')
      const core = (want.tools as { core: string[] }).core
      const todo = core.indexOf('todo')
      if (todo >= 0) core.splice(todo + 1, 0, 'update_plan')
      const ask = core.indexOf('ask_user_question')
      if (ask >= 0) core.splice(ask + 1, 0, 'ui_guide')
      // Recipes that offer `present` now offer the media generation tools right after it.
      const present = core.indexOf('present')
      if (present >= 0) core.splice(present + 1, 0, 'generate_image', 'generate_video')
    }
    if (name === 'minimal') {
      // The tool allowlist moved from a composition entry to the preset's own `tools.allow`.
      expect(got.tools).toMatchObject({ allow: ['read', 'grep', 'find', 'ls'] })
      delete (got.tools as Record<string, unknown>).allow
      delete want.composition
      expect(got.sandbox).toMatchObject(intended.sandbox as object)
      delete got.sandbox
      delete want.sandbox
      // minimal inherits base (no command table) and now takes the permission's.
      delete got.approval
      delete want.approval
      delete got.subagent
      delete want.subagent
    }
    expect(got).toEqual(want)
  })

  it('keeps the frozen baseline untouched and permission-less', () => {
    const resolved = resolvePreset('minimal-rl', docs)
    expect(resolved.hash).toBe(golden['minimal-rl']!.hash)
    expect(resolved.permission).toBeUndefined()
  })
})

describe('resolving a recipe under a chosen permission', () => {
  it('layers the overlay after the recipe and reports the permission', () => {
    const ptc = resolvePreset('ptc', docs, { permission: 'read-only' })
    expect(ptc.permission).toBe('read-only')
    expect(ptc.view.permission).toBe('read-only')
    expect((ptc.doc.providers as { 'tool-policy': { provider: string } })['tool-policy'].provider).toBe(
      'read-only',
    )
    expect(ptc.doc.disclosure).toBe('code')
    expect(validatePreset(ptc.doc)).toMatchObject({ ok: true })
  })

  it('gives the same permission fields to every recipe, whatever it extends', () => {
    for (const permission of ['read-only', 'workspace-write', 'full-access'] as const) {
      const standard = resolvePreset('standard', docs, { permission }).doc
      const coding = resolvePreset('minimal-code', docs, { permission })
      const tools = ['read', 'write', 'edit', 'shell', 'job_output', 'job_list', 'job_kill']
      expect(coding.chain).toEqual(['base', 'standard', 'minimal-code'])
      expect(coding.doc).toEqual({
        ...standard,
        name: 'minimal-code',
        model: {
          ...(standard.model as object),
          prompt_sections: ['persona', 'environment', 'tools-direct', 'shell-foreground', 'coding-doctrine'],
        },
        tools: { ...(standard.tools as object), core: tools, allow: tools },
      })
      const fields = ['standard', 'ptc', 'channel', 'minimal'].map((name) => {
        const doc = resolvePreset(name, docs, { permission }).doc as Record<string, Record<string, unknown>>
        return {
          policy: doc.providers?.['tool-policy'],
          commands: doc.approval?.command_policy,
          level: doc.sandbox?.level,
          unavailable: doc.sandbox?.on_unavailable,
          isolation: doc.subagent?.isolation,
        }
      })
      for (const one of fields) expect(one).toEqual(fields[0])
    }
  })

  // The recipe of the leaderboard runs, shipped so that a run needs no extra package. Everything it
  // changes in `standard` is written here, so a new difference cannot arrive unnoticed.
  it('standard-plus is standard with the run settings, ten tools and the bench switches, nothing else', () => {
    for (const permission of ['read-only', 'workspace-write', 'full-access'] as const) {
      const base = resolvePreset('standard', docs, { permission }).doc
      const shipped = resolvePreset('standard-plus', docs, { permission })
      expect(shipped.chain).toEqual(['base', 'standard', 'standard-plus'])
      expect(shipped.doc).toEqual({
        ...base,
        name: 'standard-plus',
        budget: { ...(base.budget as object), per_request_cap: null },
        model: {
          ...(base.model as object),
          max_tokens: 131072,
          thinking: { ...((base.model as { thinking?: object }).thinking ?? {}), primary: 'max' },
          background_requests: 'off',
        },
        tools: {
          ...(base.tools as object),
          allow: [
            'shell',
            'read',
            'write',
            'edit',
            'grep',
            'find',
            'ls',
            'job_output',
            'job_list',
            'job_kill',
          ],
          eval_tweaks: BENCH_SWITCHES,
        },
        subagent: { ...(base.subagent as object), max_depth: 0 },
      })
      expect(shipped.view.model.backgroundRequests).toBe('off')
    }
  })

  // The list is inherited: a recipe that extends `standard` without its own list has the check too.
  it('resolves the delivery check into every recipe built on standard or ptc, and into no other', () => {
    const sections = (name: string) => resolvePreset(name, docs).view.model.promptSections ?? []
    for (const name of ['standard', 'claw', 'standard-windows', 'standard-plus']) {
      const list = sections(name)
      expect(list.indexOf('delivery-check'), name).toBe(list.indexOf('coding-doctrine') + 1)
      expect(list.indexOf('coding-doctrine'), name).toBeGreaterThanOrEqual(0)
    }
    expect(sections('ptc').slice(-2)).toEqual(['delivery-check', 'code-doctrine'])
    const others = Object.keys(docs).filter(
      (name) =>
        name !== 'base' &&
        !name.startsWith('permission-') &&
        !['standard', 'claw', 'standard-windows', 'standard-plus', 'ptc'].includes(name),
    )
    expect(others.sort()).toEqual(['channel', 'minimal', 'minimal-code', 'minimal-rl'])
    for (const name of others) expect(sections(name), name).not.toContain('delivery-check')
  })

  it('leaves every other shipped recipe without bench switches and with both background requests', () => {
    for (const [name, doc] of Object.entries(docs)) {
      if (name === 'standard-plus') continue
      expect((doc.tools as { eval_tweaks?: unknown } | undefined)?.eval_tweaks, name).toBeUndefined()
      expect(
        (doc.model as { background_requests?: unknown } | undefined)?.background_requests,
        name,
      ).toBeUndefined()
    }
    expect(resolvePreset('standard', docs).view.model.backgroundRequests).toBeUndefined()
  })

  it('is deterministic about which document it hashes', () => {
    expect(resolvePreset('ptc', docs, { permission: 'read-only' }).hash).not.toBe(
      resolvePreset('ptc', docs, { permission: 'workspace-write' }).hash,
    )
    expect(resolvePreset('ptc', docs).hash).toBe(
      resolvePreset('ptc', docs, { permission: 'workspace-write' }).hash,
    )
  })

  it.each(['read-only', 'workspace-write', 'full-access'] as const)(
    'refuses the retired %s recipe alias',
    (name) => {
      expect(() => resolvePreset(name, docs)).toThrow(/Retired.*clean home/)
      expect(() => resolvePreset(name, docs, { permission: name })).toThrow(/Retired.*clean home/)
    },
  )

  it('refuses a level for a recipe that carries its own table', () => {
    expect(() => resolvePreset('standard-windows', docs, { permission: 'read-only' })).toThrow(
      'carries its own permission settings',
    )
    expect(resolvePreset('standard-windows', docs).permission).toBeUndefined()
  })

  it('never lets an overlay lower a required sandbox to L0', () => {
    expect(() => resolvePreset('claw', docs, { permission: 'full-access' })).toThrow('requires sandbox')
    expect(resolvePreset('claw', docs, { permission: 'read-only' }).doc.sandbox).toMatchObject({
      required: true,
      level: 'L1',
    })
  })

  it('lets an overlay choose the Windows write restriction but never a recipe fix it for itself', () => {
    for (const permission of ['read-only', 'workspace-write'] as const)
      expect(resolvePreset('standard', docs, { permission }).doc.sandbox).toMatchObject({
        windows_mode: 'write-restricted',
      })
    expect(resolvePreset('standard', docs, { permission: 'full-access' }).doc.sandbox).not.toHaveProperty(
      'windows_mode',
    )
    // A recipe that states the mode is fixing its own permission, like one that states a level.
    const own = {
      ...docs,
      own: { name: 'own', extends: 'standard', sandbox: { windows_mode: 'require-full' } },
    }
    expect(() => resolvePreset('own', own, { permission: 'workspace-write' })).toThrow(
      'carries its own permission settings',
    )
    expect(resolvePreset('own', own).doc.sandbox).toMatchObject({ windows_mode: 'require-full' })
  })

  it('keeps windows_mode strictly separate from required isolation in an overlay', () => {
    const overlay = docs['permission-workspace-write']!
    const carrying = (sandbox: Record<string, unknown>) => ({
      ...docs,
      'permission-workspace-write': { ...overlay, sandbox: { ...(overlay.sandbox as object), ...sandbox } },
    })
    expect(() =>
      resolvePreset('standard', carrying({ required: false }), { permission: 'workspace-write' }),
    ).toThrow('sandbox.required')
    expect(() =>
      resolvePreset('standard', carrying({ windows_mode: 'write-restricted' }), {
        permission: 'workspace-write',
      }),
    ).not.toThrow()
    // The recipe's own required isolation survives the overlay's windows_mode.
    expect(resolvePreset('claw', docs, { permission: 'workspace-write' }).doc.sandbox).toMatchObject({
      required: true,
      windows_mode: 'write-restricted',
    })
  })

  it('does not let a permission overlay be opened as a session recipe', () => {
    expect(() => resolvePreset('permission-read-only', docs)).toThrow('not a preset')
  })

  it('refuses an overlay that writes outside the permission axis', () => {
    const bad = {
      ...docs,
      'permission-read-only': { ...docs['permission-read-only']!, sandbox: { required: false } },
    }
    expect(() => resolvePreset('standard', bad, { permission: 'read-only' })).toThrow('sandbox.required')
  })
})

describe('a recipe that names its own tool policy provider', () => {
  const strict: PresetDoc = {
    name: 'strict',
    extends: 'standard',
    providers: { 'tool-policy': { provider: 'acme.strict' } },
  }
  it('keeps it, and takes no level on top of it', () => {
    const catalogue = { ...docs, strict }
    const resolved = resolvePreset('strict', catalogue)
    expect((resolved.doc.providers as { 'tool-policy': { provider: string } })['tool-policy'].provider).toBe(
      'acme.strict',
    )
    expect(resolved.permission).toBeUndefined()
    expect(() => resolvePreset('strict', catalogue, { permission: 'full-access' })).toThrow(
      'carries its own permission settings',
    )
  })
  it('is not mistaken for a profile that selects one policy provider for every document', () => {
    const selected = Object.fromEntries(
      Object.entries(docs).map(([name, doc]) => [
        name,
        {
          ...doc,
          providers: { ...(doc.providers as object), 'tool-policy': { provider: 'acme.deployment' } },
        },
      ]),
    )
    const resolved = resolvePreset('ptc', selected, { permission: 'read-only' })
    expect(resolved.permission).toBe('read-only')
    expect((resolved.doc.providers as { 'tool-policy': { provider: string } })['tool-policy'].provider).toBe(
      'acme.deployment',
    )
  })
})
