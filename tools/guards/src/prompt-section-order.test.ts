import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isTestFile, listSourceFiles, repoRoot } from './repo.js'

const root = repoRoot()

/**
 * The canonical claim table for every model-visible prompt section, across at least three
 * mechanisms that can contribute one: @agnes/code's Operation.contribute (validated locally by
 * packages/code/src/prompts/sections.ts's own validateSections()); the 'context' hook
 * (packages/base/extensions/*'s escape hatch, which validateSections never sees because it sets
 * its order through a hook payload, not through that table); and packages/core's own hardcoded
 * orders (the untrusted-envelope rule section and Core's own sections and live notes).
 * This file is the one place the first two are checked against each other: base cannot import
 * code's module (no dependency edge runs that direction — packages/base/package.json names no
 * @agnes/code dependency, and packages/code's @agnes/base entry is a devDependency, never bundled
 * at runtime), so the cross-check has to live above both, as a second, independent read of what
 * each package's source literally says.
 *
 * The 'core'-owned rows are reserved values that packages/core writes as section literals. Leaving
 * its orders out of the table is what let a code or base row claim any of core's orders and pass
 * every check here anyway, and what let a new core live note land on an order base already owned
 * ('core:unattended-run' once shared 113 with 'workflow:receipts'). The table lists them, and the
 * core scan below checks that every literal section in packages/core/src claims its row, so the
 * no-duplicate-order check covers all three mechanisms' numbers at once.
 *
 * A change to either side's order without a matching change here is exactly the defect this guard
 * exists to catch: a `packages/base` file registering a context-hook section whose order collides
 * with a row `packages/code`'s own table already owns, with nothing to notice. 'skills' collided
 * with 'tools:sdk' at order 150 once. It now claims order 160, after tool doctrine and before
 * channel style. The hook writes author field `content`; Core maps that to protocol `text`.
 *
 * A blind spot this file cannot close: packages/base/extensions/hooks-runner forwards user-authored
 * hook scripts, which can return a 'context' hook result carrying a `sections` array with any order
 * they like. Nothing here statically scans those scripts — they are loaded at runtime, not literal
 * source in this repository — so this guard covers first-party packages/base source files that
 * contain a hook-section literal directly, not whatever a script loaded through hooks-runner returns.
 */
const CANONICAL_PROMPT_SECTIONS: ReadonlyArray<{
  id: string
  order: number
  owner: 'code' | 'base' | 'core' | 'superagent' | 'knowledge' | 'fusion-x'
}> = [
  // packages/core/src/request/envelope.ts's UNTRUSTED_RULE_SECTION. Prepended ahead of every sorted
  // section rather than sorted in with them, but it still occupies order 0 in the same numbering
  // space, so a future row claiming 0 would collide with it at the wire even though nothing here
  // scans envelope.ts to notice.
  { id: 'core:untrusted-envelope', order: 0, owner: 'core' },
  { id: 'persona', order: 1, owner: 'code' },
  { id: 'environment', order: 110, owner: 'code' },
  // packages/core/src/execution/turn/inference.ts: the note that Computer Use is not offered to
  // the selected model.
  { id: 'core:computer-use-model', order: 111, owner: 'core' },
  // Live repository guidance supplied by the official context-rules extension.
  { id: 'core:child-receipts', order: 112, owner: 'core' },
  { id: 'workflow:receipts', order: 113, owner: 'base' },
  // packages/core/src/execution/turn/turn-limits.ts: a live note, delivered at the tail.
  { id: 'core:turn-limits', order: 114, owner: 'core' },
  { id: 'tools-available', order: 115, owner: 'code' },
  // packages/core/src/execution/turn/inference.ts: the unattended-run live note, delivered at the
  // tail after the turn-limits note.
  { id: 'core:unattended-run', order: 116, owner: 'core' },
  // The jobs extension's live note naming background jobs that ended since the model was told.
  { id: 'jobs:completed', order: 117, owner: 'base' },
  // The MCP search extension's live note naming configured servers still connecting or failed.
  { id: 'mcp:readiness', order: 118, owner: 'base' },
  { id: 'mcp:tool-review', order: 119, owner: 'base' },
  { id: 'agents-md', order: 120, owner: 'base' },
  { id: 'core:permissions', order: 121, owner: 'core' },
  { id: 'core:session-rules', order: 122, owner: 'core' },
  // The knowledge base plugin's live note: titles of the workspace's trusted sources.
  { id: 'knowledge:index', order: 123, owner: 'knowledge' },
  { id: 'tools-direct', order: 124, owner: 'code' },
  // The jobs extension's live notes inside a container with a readable memory limit: the limits, once,
  // and the newest kill at the limit that no tool result has reported.
  { id: 'jobs:container-limits', order: 126, owner: 'base' },
  { id: 'jobs:oom', order: 127, owner: 'base' },
  { id: 'memory:index', order: 131, owner: 'core' },
  { id: 'coding-doctrine', order: 130, owner: 'code' },
  { id: 'delivery-check', order: 135, owner: 'code' },
  { id: 'code-doctrine', order: 140, owner: 'code' },
  { id: 'tools:sdk', order: 150, owner: 'code' },
  { id: 'core:deferred-tools', order: 155, owner: 'core' },
  { id: 'skills', order: 160, owner: 'base' },
  { id: 'plan-mode', order: 162, owner: 'base' },
  { id: 'persistent-goal', order: 164, owner: 'base' },
  { id: 'clock', order: 166, owner: 'base' },
  { id: 'core:context-permission', order: 167, owner: 'core' },
  { id: 'session-query', order: 168, owner: 'base' },
  // The knowledge base plugin's fixed rules for answering from its results.
  { id: 'knowledge', order: 169, owner: 'knowledge' },
  { id: 'channel-style', order: 170, owner: 'code' },
  // packages/core/src/loop/request-options.ts: a loop's own system text, after everything else.
  // packages/superagent's context hook: its prompt section after channel style, and its one live note right after it.
  { id: 'superagent:policy', order: 180, owner: 'superagent' },
  { id: 'superagent-notices', order: 181, owner: 'superagent' },
  // packages/fusion-x's context hook: its protocol and worker sections after Superagent's, and its
  // live nudge note right after them.
  { id: 'fusion-x:protocol', order: 184, owner: 'fusion-x' },
  { id: 'fusion-x:worker', order: 185, owner: 'fusion-x' },
  { id: 'fusion-x:nudge', order: 186, owner: 'fusion-x' },
  { id: 'loop:system', order: 1000, owner: 'core' },
  // A context hook's additionalContext travels as a tail note, not a section.
]

// code's own PROMPT_SECTIONS literal always writes source right after order. A context hook's
// author return writes `content` after order; packages/core/src/hooks/returns.ts maps that field
// to the protocol name `text` and rejects a hook that already says `text`.
const CODE_SECTION_RE = /id:\s*'([\w:-]+)'\s*,\s*order:\s*(\d+)\s*,\s*source:/g
const HOOK_SECTION_RE = /id:\s*'([\w:-]+)'\s*,\s*order:\s*(\d+)\s*,\s*content:/g

function extract(re: RegExp, text: string): Array<{ id: string; order: number }> {
  return [...text.matchAll(re)].map((m) => ({ id: m[1] as string, order: Number(m[2]) }))
}

describe('prompt section order table has one claimant per order, across both contribution paths', () => {
  it('the canonical table itself has no duplicate order and no duplicate id', () => {
    const orders = CANONICAL_PROMPT_SECTIONS.map((s) => s.order)
    const ids = CANONICAL_PROMPT_SECTIONS.map((s) => s.id)
    expect(new Set(orders).size).toBe(orders.length)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("packages/code/src/prompts/sections.ts's PROMPT_SECTIONS matches the canonical table exactly", () => {
    const file = join(root, 'packages/code/src/prompts/sections.ts')
    const pairs = extract(CODE_SECTION_RE, readFileSync(file, 'utf8'))
    // Only the rows packages/code's own table is expected to list: it carries every 'code'-owned
    // section plus the reserved 'base' slot, but never a 'core' row (core's orders are never
    // registered in this file — see the 'core'-owned rows' comments above), so comparing against
    // the full canonical table would fail this test for a reason that has nothing to do with code.
    const codeTableRows = CANONICAL_PROMPT_SECTIONS.filter((s) => s.owner === 'code' || s.owner === 'base')
    for (const want of codeTableRows)
      expect(pairs, want.id).toContainEqual({ id: want.id, order: want.order })
    expect(pairs.length, relative(root, file)).toBe(codeTableRows.length)
  })

  it('no packages/base source file registers a context-hook section at an order the table gives to someone else', () => {
    const baseSrcDirs = [join(root, 'packages/base/src'), join(root, 'packages/base/extensions')]
    const byOrder = new Map(CANONICAL_PROMPT_SECTIONS.map((s) => [s.order, s.id]))
    const seenBaseIds = new Set<string>()
    for (const dir of baseSrcDirs) {
      for (const f of listSourceFiles(dir)) {
        if (isTestFile(f)) continue
        const text = readFileSync(f, 'utf8')
        // Scoped to files that actually register a 'context' hook: an incidental id/order pair
        // elsewhere (a fixture object, an unrelated registry) is not a prompt-section claim, and
        // scanning every file for the bare pattern would make this guard fire on those.
        if (!/hooks\.register\(\s*['"]context['"]/.test(text)) continue
        for (const { id, order } of extract(HOOK_SECTION_RE, text)) {
          const claimant = byOrder.get(order)
          expect(claimant, `${relative(root, f)} claims order ${order} for '${id}'`).toBe(id)
          seenBaseIds.add(id)
        }
      }
    }
    // Every official base context contributor must fill its canonical section.
    for (const s of CANONICAL_PROMPT_SECTIONS)
      if (s.owner === 'base') expect(seenBaseIds.has(s.id), s.id).toBe(true)
  })

  // Plugin packages that register context-hook sections: each may write only the rows the table
  // gives it, at their orders, and must keep writing every one of them.
  it.each([
    ['superagent', 'packages/superagent/src'],
    ['knowledge', 'packages/knowledge/src'],
  ] as const)(
    'packages/%s registers its context-hook sections at the orders the table gives them',
    (owner, dir) => {
      const byId = new Map(CANONICAL_PROMPT_SECTIONS.map((s) => [s.id, s]))
      const seen = new Set<string>()
      for (const f of listSourceFiles(join(root, dir))) {
        if (isTestFile(f)) continue
        const text = readFileSync(f, 'utf8')
        if (!/hooks\.register\(\s*['"]context['"]/.test(text)) continue
        for (const { id, order } of extract(HOOK_SECTION_RE, text)) {
          const row = byId.get(id)
          expect(
            row?.owner,
            `${relative(root, f)} writes section '${id}' that the table does not give it`,
          ).toBe(owner)
          expect(order, `${relative(root, f)} writes '${id}' at order ${order}`).toBe(row?.order)
          seen.add(id)
        }
      }
      for (const s of CANONICAL_PROMPT_SECTIONS)
        if (s.owner === owner) expect(seen.has(s.id), s.id).toBe(true)
    },
  )

  it('packages/fusion-x registers its prompt sections at the orders the table gives them', () => {
    const byId = new Map(CANONICAL_PROMPT_SECTIONS.map((s) => [s.id, s]))
    const seen = new Set<string>()
    for (const f of listSourceFiles(join(root, 'packages/fusion-x/src'))) {
      if (isTestFile(f)) continue
      const text = readFileSync(f, 'utf8')
      for (const { id, order } of extract(HOOK_SECTION_RE, text)) {
        const row = byId.get(id)
        expect(
          row?.owner,
          `${relative(root, f)} writes section '${id}' that the table does not give it`,
        ).toBe('fusion-x')
        expect(order, `${relative(root, f)} writes '${id}' at order ${order}`).toBe(row?.order)
        seen.add(id)
      }
    }
    // The scan must keep finding all three of fusion-x's literal sections, or it checks nothing.
    for (const s of CANONICAL_PROMPT_SECTIONS)
      if (s.owner === 'fusion-x') expect(seen.has(s.id), s.id).toBe(true)
  })

  it('every literal section in packages/core/src claims its canonical row', () => {
    const byId = new Map(CANONICAL_PROMPT_SECTIONS.map((s) => [s.id, s]))
    const seen = new Set<string>()
    for (const f of listSourceFiles(join(root, 'packages/core/src'))) {
      if (isTestFile(f)) continue
      for (const { id, order } of extract(CODE_SECTION_RE, readFileSync(f, 'utf8'))) {
        const row = byId.get(id)
        expect(row, `${relative(root, f)} writes section '${id}' that the table does not list`).toBeDefined()
        expect(order, `${relative(root, f)} writes '${id}' at order ${order}`).toBe(row?.order)
        seen.add(id)
      }
    }
    // The scan must keep finding core's literal sections, or it checks nothing.
    for (const id of ['core:untrusted-envelope', 'core:turn-limits', 'core:unattended-run'])
      expect(seen.has(id), id).toBe(true)
  })

  it('the extractors are not dead regexes: each matches its own file shape and not the other', () => {
    const codeLiteral = "{ id: 'persona', order: 1, source: 'file', owner: 'code' },"
    const hookLiteral =
      "{\n        id: 'example-section',\n        order: 999,\n        content: 'x',\n      }"
    expect(extract(CODE_SECTION_RE, codeLiteral)).toEqual([{ id: 'persona', order: 1 }])
    expect(extract(HOOK_SECTION_RE, hookLiteral)).toEqual([{ id: 'example-section', order: 999 }])
    expect(extract(HOOK_SECTION_RE, codeLiteral)).toEqual([])
    expect(extract(CODE_SECTION_RE, hookLiteral)).toEqual([])
    expect(extract(CODE_SECTION_RE, 'no match here')).toEqual([])
  })
})
