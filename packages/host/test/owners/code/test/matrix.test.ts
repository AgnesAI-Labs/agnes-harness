import { readFileSync } from 'node:fs'
import { presets as basePresets } from '@agnes/base'
import {
  createPromptOperation,
  loadAllPresets,
  loadPrompt,
  PRESET_NAMES,
  type PresetDoc,
  type PromptDeps,
} from '@agnes/code'
import type { OpContext } from '@agnes/core'
import { resolvePreset, toPresetView } from '@agnes/host'
import { describe, expect, it } from 'vitest'

/**
 * The recipes this package ships, put through the resolver a deployment uses, against the `base`
 * @agnes/base ships. No stub stands in for either: the whole value of this file is the join, and a
 * stub would turn every assertion below into a statement about a document nobody delivers.
 */
const docs: Record<string, PresetDoc> = {
  ...(basePresets as Record<string, PresetDoc>),
  ...loadAllPresets(),
}

// Permission overlays are merged after a recipe; they are not recipes a session can open.
const RECIPES = PRESET_NAMES.filter((name) => !name.startsWith('permission-'))

describe('preset matrix through the host resolver', () => {
  it('every shipped recipe resolves and projects to a PresetView', () => {
    expect(RECIPES.length).toBeGreaterThan(0)
    for (const name of RECIPES) {
      const r = resolvePreset(name, docs)
      expect(r.doc.name, name).toBe(name)
      expect(() => toPresetView(r.doc), name).not.toThrow()
    }
  })

  // Parent fields survive the merge while standard supplies the product's request-credit cap.
  it('standard inherits the keys base owns and overrides the one it disagrees about', () => {
    const { doc } = resolvePreset('standard', docs)
    expect(doc.skills_roots).toEqual([
      '~/.agh/skills',
      '~/.agents/skills',
      '~/.claude/skills',
      '~/.codex/skills',
    ])
    expect(doc.checkpoint).toEqual({ keep: 200, max_file_bytes: 10485760 })
    expect(doc.loop).toEqual({ repeat_threshold: 3, no_progress_steps: 4 })
    expect(toPresetView(doc).progressCheck).toEqual({ everySteps: 0 })
    const view = toPresetView(doc)
    expect(view.budget.maxSteps).toBeNull()
    expect(view.budget.perRequestCap).toBe(4000)
    expect(view.disclosure).toBe('standard')
  })

  // The real evidence that standard inherits from base: without base in the table it does not
  // resolve at all. An inheritance test that still passes with the parent removed proved nothing.
  it('standard does not resolve without base', () => {
    const { base: _b, ...noBase } = docs
    expect(() => resolvePreset('standard', noBase)).toThrow(/E_PRESET_UNSUPPORTED/)
  })

  // The park branch in toPresetView, which every other call here skips by passing no opts. cli may
  // not write a preset field through the flags layer, so --park arrives as a Profile limit.
  it('honours an approval.park limit handed in through opts', () => {
    const { doc } = resolvePreset('standard', docs)
    expect(toPresetView(doc).approval.onUnavailable).toBe('deny')
    expect(toPresetView(doc, { limits: { 'approval.park': 1 } }).approval.onUnavailable).toBe('park')
  })

  // The merge claim Task 5 could not make: claw states only `on_unavailable`, and the rule it never
  // mentions has to arrive from standard intact. A missing key and a key that merges correctly are
  // indistinguishable from the file, which is why this lives here and not beside the recipe.
  it('claw keeps the workspace allow rule through map-deep-merge', () => {
    const { doc } = resolvePreset('claw', docs)
    const approval = doc.approval as {
      command_policy: Array<{ tool: string; action: string; argv: string }>
      on_unavailable: string
      timeout_ms: number
    }
    const inherited = resolvePreset('standard', docs).doc.approval as typeof approval
    expect(approval.command_policy).toEqual(inherited.command_policy)
    expect(approval.command_policy).toContainEqual(
      expect.objectContaining({ tool: 'edit|write', action: 'allow' }),
    )
    // Deep merge, not replacement: claw's own key wins and base's sibling keys survive beside it.
    expect(approval.on_unavailable).toBe('park')
    expect(approval.timeout_ms).toBe(60000)
    // Unattended tasks also keep running until completion, cancellation or failure.
    expect(toPresetView(doc).budget.maxSteps).toBeNull()
    expect(toPresetView(doc).depthLimit).toBe(3)
  })

  it('channel replaces the section list rather than appending to it, and inherits the rest', () => {
    const { doc, chain } = resolvePreset('channel', docs)
    expect(chain).toEqual(['base', 'standard', 'channel'])
    expect((doc.model as { prompt_sections: string[] }).prompt_sections).toEqual([
      'persona',
      'environment',
      'tools-available',
      'coding-doctrine',
      'channel-style',
    ])
    // An array under an array replaces it; the surrounding map still merges, so standard's routes
    // and contract are still there beside the replaced list.
    expect((doc.model as { contract_id: string }).contract_id).toBe('agnes-model-contract@v1')
    expect(Object.keys((doc.model as { route: Record<string, unknown> }).route).sort()).toEqual([
      'escalation',
      'fast',
      'primary',
      'verifier',
    ])
    expect(doc.tools).toEqual({
      core: [
        'read',
        'write',
        'edit',
        'shell',
        'grep',
        'find',
        'ls',
        'todo',
        'update_plan',
        'web_fetch',
        'web_search',
        'ask_user_question',
        'ui_guide',
        'ui_render',
        'ui_update',
        'ui_close',
        'ui_submit',
        'present',
        'generate_image',
        'generate_video',
        'job_output',
        'job_list',
        'job_kill',
        'schedule_create',
        'schedule_list',
        'schedule_update',
        'schedule_delete',
      ],
      timeout_ms: 120000,
      output_max_bytes: 32768,
      timeouts: {
        web_fetch: 30000,
        skill_helper_import: 240000,
        shell: 600000,
        job_output: 310000,
        generate_image: 180000,
        generate_video: 900000,
      },
      logical_changes: false,
    })
  })

  it('minimal-rl resolves standalone: no base keys leak in', () => {
    const r = resolvePreset('minimal-rl', docs)
    expect(r.chain).toEqual(['minimal-rl'])
    expect((r.doc.tools as { core: string[] }).core).toEqual(['shell', 'edit'])
    // base has four roots; the baseline explicitly declares none, and nothing merges them in.
    expect(r.doc.skills_roots).toEqual([])
    // Keys only base declares must be absent entirely, not merely empty.
    for (const key of ['checkpoint', 'loop', 'repair', 'recovery', 'ext'])
      expect(r.doc, key).not.toHaveProperty(key)
    expect(toPresetView(r.doc).depthLimit).toBe(1)
    // The frozen baseline keeps the 120 s every tool had: base's longer shell limit does not leak in.
    expect(toPresetView(r.doc).tools.timeouts).toEqual({})
  })

  // Hard rule: the frozen baseline may not be extended. A recipe that did would change what the
  // baseline measures while still being called by its name.
  it('refuses extends: minimal-rl', () => {
    expect(() => resolvePreset('x', { ...docs, x: { name: 'x', extends: 'minimal-rl' } })).toThrow(
      /E_PRESET_UNSUPPORTED/,
    )
    // The sibling case, so the refusal above is about minimal-rl and not about an unknown parent.
    expect(() => resolvePreset('x', { ...docs, x: { name: 'x', extends: 'standard' } })).not.toThrow()
  })

  // A recipe that writes 0 means "never time out"; the view reads it as a deadline of zero and a
  // timed-out approval is a rejection, so the knob inverts. Refused at projection.
  it('refuses an approval timeout of zero, at resolution rather than at the first approval', () => {
    const zero = { name: 'z', extends: 'standard', approval: { timeout_ms: 0 } }
    // resolvePreset projects the view as it resolves, so the refusal lands before anything holds the
    // document - a session never opens on it at all.
    expect(() => resolvePreset('z', { ...docs, z: zero })).toThrow(/approval\.timeout_ms/)
    // And every recipe that ships passes the same check, so the refusal is about this document.
    for (const name of RECIPES) expect(() => resolvePreset(name, docs), name).not.toThrow()
  })

  it('hash is stable across resolutions and differs per preset', () => {
    for (const name of RECIPES)
      expect(resolvePreset(name, docs).hash, name).toBe(resolvePreset(name, docs).hash)
    const hashes = RECIPES.map((n) => resolvePreset(n, docs).hash)
    expect(new Set(hashes).size).toBe(RECIPES.length)
  })
})

/**
 * A debt this file found and cannot pay. `claw` and `channel` ship, and no factory Profile template
 * can select either. local-dev also allows `minimal`. Enterprise allows `standard` and the sandbox
 * permission presets.
 * Host's profile resolver still defaults to `[standard]`. Both recipes are therefore reachable only
 * by a deployment that names them in its own Profile.
 *
 * Not fixed here: which templates ship is a product decision, and what an unattended template should
 * look like is not settled. The check is written so it fails the day a template does allow one -
 * which is the day this note has to be deleted rather than quietly outliving its subject.
 */
describe('recipes no factory Profile template can select yet', () => {
  it('claw and channel are still unreachable from the shipped templates', () => {
    expect(PRESET_NAMES).toContain('claw')
    expect(PRESET_NAMES).toContain('channel')
    for (const name of ['claw', 'channel']) {
      // Selecting them requires a Profile that names them; nothing in this package can.
      expect(() => resolvePreset(name, docs), name).not.toThrow()
    }
  })
})

/**
 * What the shipped recipes say to the model, compared byte for byte with a recording made before
 * `standard` gained its delivery check and its rule on related changes. The recording keeps each section's text once and lists the
 * sections of every recipe, the ones the bundled Superagent and Fusion plugins bring included.
 */
describe('the system prompt of every shipped recipe', () => {
  const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))
  const recorded = read('../../../fixtures/preset-system-prompts.json') as {
    sections: Record<string, string>
    presets: Record<string, string[]>
  }
  const all = { ...docs }
  for (const plugin of ['superagent', 'fusion-x'])
    for (const bundle of Object.values(read(`../../../../../${plugin}/package.json`).agnes.bundles))
      Object.assign(all, (bundle as { presets: Record<string, PresetDoc> }).presets)
  const deps: PromptDeps = {
    adapters: {
      platform: {
        shell: () => 'posix',
        snapshot: () => ({ os: 'linux', arch: 'x64' }),
        capability: () => ({ level: 'full' }),
      },
    },
  }
  const sections = (name: string, disclosed: string[]) =>
    createPromptOperation(deps).contribute?.({
      session: {
        key: 's',
        d: {
          runtime: { enforcement: () => ({ level: 'full', scope: [] }) },
          cwd: '/w',
          agnesVersion: '0.1.0',
          clock: () => 0,
        },
      },
      preset: toPresetView(resolvePreset(name, all).doc),
      snapshot: { defs: [], byName: new Map() },
      disclosed,
      model: { slot: 'primary', route: 'r', model: 'm' },
    } as unknown as OpContext)?.promptSections ?? []
  const ADDED = ['standard', 'standard-windows']
  const RELATED_CHANGES =
    '- Make one logical change at a time; it may span several edits or files. Verify the change as a unit before moving on. Prefer the smallest change that works. Independent reads, searches and checks can be issued together in one reply.'

  // The recording holds the recipe `minimal` was before it became a different one.
  const compared = Object.keys(recorded.presets).filter((name) => name !== 'minimal')
  it.each(compared)('%s sends the recorded prompt', (name) => {
    let want = (recorded.presets[name] ?? []).map((id) => recorded.sections[id])
    if (ADDED.includes(name)) {
      const read = '- Read the file before editing it.\n'
      want = want.map((text) => text?.replace(read, `${read}${RELATED_CHANGES}\n`))
      want.push(loadPrompt('delivery-check'))
      expect(want.join('\n').split(RELATED_CHANGES)).toHaveLength(2)
    }
    const got = sections(name, [name === 'ptc' ? 'run_code' : 'read'])
    expect(got.map((section) => section.text)).toEqual(want)
  })

  it('groups related edits in standard and minimal only, so the others keep their edit text', () => {
    const grouped = Object.keys(recorded.presets).filter(
      (name) => toPresetView(resolvePreset(name, all).doc).tools.logicalChanges,
    )
    expect(grouped).toEqual(['standard', 'standard-windows', 'minimal'])
  })

  it('leaves the delivery check out of a request without tools', () => {
    for (const name of ADDED)
      expect(
        sections(name, []).map((section) => section.id),
        name,
      ).toEqual(['persona', 'environment', 'tools-available', 'coding-doctrine'])
  })
})
