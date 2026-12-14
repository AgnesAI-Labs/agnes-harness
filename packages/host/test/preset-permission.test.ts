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
docs.confined = { name: 'confined', extends: 'standard', sandbox: { required: true } }
docs.alt = { name: 'alt', extends: 'standard', budget: { max_steps: 10 } }
docs['own-table'] = { name: 'own-table', extends: 'standard', approval: { command_policy: [] } }

describe('resolving a recipe under a chosen permission', () => {
  it('layers the overlay after the recipe and reports the permission', () => {
    const ptc = resolvePreset('standard', docs, { permission: 'read-only' })
    expect(ptc.permission).toBe('read-only')
    expect(ptc.view.permission).toBe('read-only')
    expect((ptc.doc.providers as { 'tool-policy': { provider: string } })['tool-policy'].provider).toBe(
      'read-only',
    )
    expect(validatePreset(ptc.doc)).toMatchObject({ ok: true })
  })

  it('gives the same permission fields to every recipe, whatever it extends', () => {
    for (const permission of ['read-only', 'workspace-write', 'full-access'] as const) {
      const fields = ['standard', 'alt'].map((name) => {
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

  it('is deterministic about which document it hashes', () => {
    expect(resolvePreset('standard', docs, { permission: 'read-only' }).hash).not.toBe(
      resolvePreset('standard', docs, { permission: 'workspace-write' }).hash,
    )
    expect(resolvePreset('standard', docs).hash).toBe(
      resolvePreset('standard', docs, { permission: 'workspace-write' }).hash,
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
    expect(() => resolvePreset('own-table', docs, { permission: 'read-only' })).toThrow(
      'carries its own permission settings',
    )
    expect(resolvePreset('own-table', docs).permission).toBeUndefined()
  })

  it('never lets an overlay lower a required sandbox to L0', () => {
    expect(() => resolvePreset('confined', docs, { permission: 'full-access' })).toThrow('requires sandbox')
    expect(resolvePreset('confined', docs, { permission: 'read-only' }).doc.sandbox).toMatchObject({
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
    expect(resolvePreset('confined', docs, { permission: 'workspace-write' }).doc.sandbox).toMatchObject({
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
    const resolved = resolvePreset('standard', selected, { permission: 'read-only' })
    expect(resolved.permission).toBe('read-only')
    expect((resolved.doc.providers as { 'tool-policy': { provider: string } })['tool-policy'].provider).toBe(
      'acme.deployment',
    )
  })
})
