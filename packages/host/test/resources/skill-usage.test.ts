import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createSkillUsage } from '../../src/runtime/assemble/skill-usage.js'

const dirs: string[] = []
const resource = 'skill/workspace/private-example/resource'
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-usage-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

it('combines successful reads across workers without changing a live window or saving conversation data', async () => {
  const dir = scratch()
  let now = 1000
  const a = createSkillUsage(dir, () => now),
    b = createSkillUsage(dir, () => now)
  const first = { contextWindow: 32000, reference: { at: now } }
  const active = await a.catalog(first, [resource])
  expect(active.usage(resource)).toEqual({ useCount: 0, firstSeenAtMs: 1000 })
  now += 50
  await Promise.all([a.used(resource), b.used(resource)])
  expect((await a.catalog(first, [resource])).usage(resource)?.useCount).toBe(0)
  const next = { contextWindow: 64000, reference: { at: now } }
  const resumed = await createSkillUsage(dir, () => now).catalog(next, [resource])
  expect(resumed.usage(resource)).toEqual({ useCount: 2, firstSeenAtMs: 1000, lastUsedAtMs: 1050 })
  expect(resumed.usage('absent')).toBeUndefined()
  expect(resumed.contextWindow).toBe(64000)
  expect(readFileSync(join(dir, 'skill-usage.json'), 'utf8')).not.toContain('private-example')
})

it('keeps statistics failures out of skill reads and never overwrites damaged state', async () => {
  const dir = scratch(),
    file = join(dir, 'skill-usage.json')
  writeFileSync(file, 'invalid', { mode: 0o600 })
  const usage = createSkillUsage(dir, () => 1)
  await usage.used(resource)
  const profile = await usage.catalog({ contextWindow: 50000, reference: { at: 1 } }, [resource])
  expect(profile.usage(resource)).toBeUndefined()
  expect(profile.contextWindow).toBe(50000)
  expect(readFileSync(file, 'utf8')).toBe('invalid')
})
