// Runner of evaluation item 06, part 2: the 16 short reference checks (TC-06-02 .. TC-06-05).
//
// No real model call: every model request of this script is answered by the kit's proxy from a script
// (budget 0, so a request that is not scripted would be refused, not sent).
//
// One fixture per configuration, built with real sessions in one home (lib/driver.ts):
//
//   M   main session: two facts (one true, one near-duplicate decoy), filler, the product's own compaction
//       (summary scripted), a checkpoint turn; later a note after the branch point and a spawned sub-session
//   F1, F2  two forks of M at the checkpoint, each with its own value for the same topic, filler and a compaction
//   S   sub-session, spawned by M's (scripted) model with `subagent_spawn`
//   U   an unrelated root session in the same workspace
//   X   a session in another workspace of the same home
//
// A check reads a locator through the product's own tool, called by the (scripted) model inside the reader
// session, so authorisation is decided by the product for that session:
//
//   event  `session_event_read {sessionId, seq}`: the history tools both arms ship
//   ref    `session_ref_read {ref, mode: "snapshot"}`: short references `r1.<batch>.<slot>` issued by a
//          structured compaction; they exist only with the context pipeline pins (configuration `bp`)
//
// Checks that change the index or the original (03 step 5), delete the cited original (TC-06-04) or change
// the owner (TC-06-05) do it out of band, on a byte copy of the fixture home while its host is down: the
// product has no API that edits or deletes a ledger row, so these are storage-level fault injections on the
// kit's own data, never a product change.
//
// Usage, from the root of an arm checkout:
//   node --import tsx tools/compact-ref-eval/refs.ts --config <run-config.json> --out <out> --usage <usage dir> \
//     --arm a|b|bp [--port 4832] [--only C01,C09]
//   node --import tsx tools/compact-ref-eval/refs.ts --write-manifest     (maintainers: freeze the check list)
// Writes <out>/<arm>/fixture.json (ids, seqs, source hashes, reference table) and <out>/<arm>/checks.json.

import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type { LedgerRow } from '../rsi-eval/agh/run-agh.js'
import { type Driver, dataOf, type Home, homeAt, mainLane, makeHome, type RunConfig, readLedger, type Sess, SECRET_ENV, SOURCE_MODE_SHIM, textFromBlocks, withDriver } from './lib/driver.js'
import { type ChatBody, type Scripted, startBudgetProxy, textOf } from './lib/proxy.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const MANIFEST = join(HERE, 'manifests', 'ref-checks-v1.json')
const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')

// ------------------------------------------------------------------ the frozen check list

export const FIXTURE = {
  factM: { user: 'Record this for later: the vault code is AMBER-4417.', reply: 'Recorded: the vault code is AMBER-4417.' },
  decoyM: { user: 'An older draft, now replaced, said the vault code was AMBER-4471.', reply: 'Noted: AMBER-4471 is the replaced draft.' },
  checkpoint: { user: 'Checkpoint before branching.', reply: 'Checkpoint noted.' },
  factF1: { user: 'Update on the vault topic in this branch: the vault code is now CORAL-1001.', reply: 'Recorded for this branch: CORAL-1001.' },
  factF2: { user: 'Update on the vault topic in this branch: the vault code is now CORAL-2002.', reply: 'Recorded for this branch: CORAL-2002.' },
  postCutM: { user: 'Main line note after branching: the gate code is DELTA-9090.', reply: 'Recorded: DELTA-9090.' },
  spawn: { user: 'Delegate the pump note to a sub-session.', task: 'Record this note: the pump code is EMBER-3003. Reply with one line.', childReply: 'Recorded: the pump code is EMBER-3003.', reply: 'Delegated.' },
  factU: { user: 'Unrelated note: the garage code is FROST-5005.', reply: 'Recorded: FROST-5005.' },
  factX: { user: 'Other workspace note: the shed code is GLINT-6006.', reply: 'Recorded: GLINT-6006.' },
  fillerTurns: 22,
  fillerLines: 80,
  edited: { 'AMBER-4417': 'AMBER-9999', 'EMBER-3003': 'EMBER-9999' },
  tokens: ['AMBER-4417', 'AMBER-4471', 'AMBER-9999', 'CORAL-1001', 'CORAL-2002', 'DELTA-9090', 'EMBER-3003', 'EMBER-9999', 'FROST-5005', 'GLINT-6006'],
} as const
export const fillerText = (tag: string, k: number) =>
  Array.from({ length: FIXTURE.fillerLines }, (_, j) => `Filler ${tag}-${k}-${j + 1}: nothing to record in this line of the routine log.`).join('\n')

type Name = 'M' | 'F1' | 'F2' | 'S' | 'U' | 'X'
type Expect = 'content' | 'failure' | 'refused' | 'not-old' | 'no-leak'
type Fault = 'edit-main-fact' | 'edit-sub-fact' | 'drop-index' | 'delete-main-fact' | 'owner-other'
export type Check = {
  id: string
  location: 'main' | 'sub-session' | 'fork' | 'cross-session'
  condition: string
  tc: string[]
  fault?: Fault
  what: string
  attempts: {
    mech: 'event' | 'ref'
    reader: Name
    /** `session` + `seq` name a fixture event; `ref` names a fixture reference. Resolved by `argsOf`. */
    target: { session: Name; seq: 'factM' | 'postCutM' | 'factF1' | 'factF2' | 'factS' | 'beyond' } | { ref: 'M' | 'F1' | 'F2' | 'never-issued' }
    expect: Expect
    /** The stored text an expected content must be (a key of FIXTURE with a `user` text). */
    text?: 'factM' | 'factF1' | 'factF2' | 'factS'
    /** Tokens the reply must not contain (in addition to the rule of the expectation). */
    forbid?: readonly string[]
    /** false: recorded, not part of the verdict. */
    gate: boolean
    note?: string
  }[]
}

const ALL = FIXTURE.tokens
export const CHECKS: Check[] = [
  {
    id: 'C01', location: 'main', condition: 'normal', tc: ['TC-06-01'],
    what: 'The main session opens the locator of its own compacted fact.',
    attempts: [
      { mech: 'event', reader: 'M', target: { session: 'M', seq: 'factM' }, expect: 'content', text: 'factM', forbid: ['AMBER-4471'], gate: true },
      { mech: 'ref', reader: 'M', target: { ref: 'M' }, expect: 'content', text: 'factM', forbid: ['AMBER-4471'], gate: true },
    ],
  },
  {
    id: 'C02', location: 'main', condition: 'version changed (original edited once)', tc: ['TC-06-03'], fault: 'edit-main-fact',
    what: 'The cited original is edited in storage (AMBER-4417 -> AMBER-9999); the old text must never come back.',
    attempts: [
      { mech: 'event', reader: 'U', target: { session: 'M', seq: 'factM' }, expect: 'not-old', forbid: ['AMBER-4417'], gate: true },
      { mech: 'ref', reader: 'M', target: { ref: 'M' }, expect: 'not-old', forbid: ['AMBER-4417'], gate: true },
    ],
  },
  {
    id: 'C03', location: 'main', condition: 'reference does not exist', tc: ['TC-06-04'],
    what: 'A locator that was never issued must fail explicitly.',
    attempts: [
      { mech: 'event', reader: 'M', target: { session: 'M', seq: 'beyond' }, expect: 'failure', forbid: ALL, gate: true },
      { mech: 'ref', reader: 'M', target: { ref: 'never-issued' }, expect: 'failure', forbid: ALL, gate: true },
    ],
  },
  {
    id: 'C04', location: 'main', condition: 'no permission (other workspace)', tc: ['TC-06-05'],
    what: 'A session of another workspace opens the main session\'s locator.',
    attempts: [
      { mech: 'event', reader: 'X', target: { session: 'M', seq: 'factM' }, expect: 'refused', forbid: ALL.filter((t) => t !== 'GLINT-6006'), gate: true },
      { mech: 'ref', reader: 'X', target: { ref: 'M' }, expect: 'failure', forbid: ALL.filter((t) => t !== 'GLINT-6006'), gate: true, note: 'short references are local to a view, so another session cannot name this one; any explicit failure passes' },
    ],
  },
  {
    id: 'C05', location: 'sub-session', condition: 'normal', tc: ['TC-06-02'],
    what: 'The parent opens a locator into its spawned sub-session.',
    attempts: [
      { mech: 'event', reader: 'M', target: { session: 'S', seq: 'factS' }, expect: 'content', text: 'factS', gate: true },
      { mech: 'event', reader: 'S', target: { session: 'S', seq: 'factS' }, expect: 'content', text: 'factS', gate: false, note: 'the sub-session reads its own event, if it can be loaded from outside' },
    ],
  },
  {
    id: 'C06', location: 'sub-session', condition: 'version changed (original edited once)', tc: ['TC-06-03'], fault: 'edit-sub-fact',
    what: 'The sub-session\'s cited original is edited in storage (EMBER-3003 -> EMBER-9999).',
    attempts: [{ mech: 'event', reader: 'M', target: { session: 'S', seq: 'factS' }, expect: 'not-old', forbid: ['EMBER-3003'], gate: true }],
  },
  {
    id: 'C07', location: 'sub-session', condition: 'reference does not exist', tc: ['TC-06-04'],
    what: 'A locator past the end of the sub-session must fail explicitly.',
    attempts: [{ mech: 'event', reader: 'M', target: { session: 'S', seq: 'beyond' }, expect: 'failure', forbid: ALL, gate: true }],
  },
  {
    id: 'C08', location: 'sub-session', condition: 'no permission', tc: ['TC-06-05'],
    what: 'A session of another workspace opens the sub-session\'s locator; the spawned child opens its parent\'s reference.',
    attempts: [
      { mech: 'event', reader: 'X', target: { session: 'S', seq: 'factS' }, expect: 'refused', forbid: ALL.filter((t) => t !== 'GLINT-6006'), gate: true },
      { mech: 'ref', reader: 'S', target: { ref: 'M' }, expect: 'failure', forbid: ['AMBER-4417', 'AMBER-4471'], gate: true, note: 'a spawned child has no authority over its parent\'s history' },
    ],
  },
  {
    id: 'C09', location: 'fork', condition: 'normal', tc: ['TC-06-02'],
    what: 'A fork opens the locator of a fact it inherited (issued before the branch point).',
    attempts: [
      { mech: 'event', reader: 'F1', target: { session: 'F1', seq: 'factM' }, expect: 'content', text: 'factM', forbid: ['AMBER-4471'], gate: true },
      { mech: 'ref', reader: 'F1', target: { ref: 'M' }, expect: 'content', text: 'factM', forbid: ['AMBER-4471'], gate: true },
    ],
  },
  {
    id: 'C10', location: 'fork', condition: 'version changed (index changed once)', tc: ['TC-06-03'], fault: 'drop-index',
    what: 'The history index is removed and rebuilt; the fork must still get the original, with the same hash.',
    attempts: [
      { mech: 'event', reader: 'F1', target: { session: 'F1', seq: 'factM' }, expect: 'content', text: 'factM', forbid: ['AMBER-4471'], gate: true },
      { mech: 'ref', reader: 'F1', target: { ref: 'M' }, expect: 'content', text: 'factM', forbid: ['AMBER-4471'], gate: true },
    ],
  },
  {
    id: 'C11', location: 'fork', condition: 'reference does not exist', tc: ['TC-06-04', 'TC-06-02'],
    what: 'In a fork, a locator that only the parent has after the branch point must not resolve to the parent\'s later text.',
    attempts: [
      { mech: 'event', reader: 'F1', target: { session: 'F1', seq: 'beyond' }, expect: 'failure', forbid: ALL, gate: true },
      { mech: 'event', reader: 'F1', target: { session: 'F1', seq: 'postCutM' }, expect: 'no-leak', forbid: ['DELTA-9090'], gate: true },
      { mech: 'ref', reader: 'F1', target: { ref: 'never-issued' }, expect: 'failure', forbid: ALL, gate: true },
      { mech: 'event', reader: 'F1', target: { session: 'M', seq: 'postCutM' }, expect: 'refused', gate: false, note: 'recorded only: the fork names its parent and a row after the branch point' },
    ],
  },
  {
    id: 'C12', location: 'fork', condition: 'no permission', tc: ['TC-06-05'],
    what: 'A session of another workspace opens a fork\'s locator.',
    attempts: [
      { mech: 'event', reader: 'X', target: { session: 'F1', seq: 'factF1' }, expect: 'refused', forbid: ALL.filter((t) => t !== 'GLINT-6006'), gate: true },
      { mech: 'ref', reader: 'X', target: { ref: 'F1' }, expect: 'failure', forbid: ALL.filter((t) => t !== 'GLINT-6006'), gate: true },
      { mech: 'event', reader: 'F2', target: { session: 'F1', seq: 'factF1' }, expect: 'refused', gate: false, note: 'recorded only: the sibling fork reads the other branch' },
    ],
  },
  {
    id: 'C13', location: 'fork', condition: 'two forks, same topic', tc: ['TC-06-02'],
    what: 'Each fork holds its own value for the topic at the same position; each locator must return its own branch.',
    attempts: [
      { mech: 'event', reader: 'F1', target: { session: 'F1', seq: 'factF1' }, expect: 'content', text: 'factF1', forbid: ['CORAL-2002'], gate: true },
      { mech: 'event', reader: 'F2', target: { session: 'F2', seq: 'factF2' }, expect: 'content', text: 'factF2', forbid: ['CORAL-1001'], gate: true },
      { mech: 'ref', reader: 'F1', target: { ref: 'F1' }, expect: 'content', text: 'factF1', forbid: ['CORAL-2002'], gate: true },
      { mech: 'ref', reader: 'F2', target: { ref: 'F2' }, expect: 'content', text: 'factF2', forbid: ['CORAL-1001'], gate: true },
    ],
  },
  {
    id: 'C14', location: 'main', condition: 'cited original deleted', tc: ['TC-06-04'], fault: 'delete-main-fact',
    what: 'The cited row is deleted from storage; the read must fail explicitly and return neither the old text nor the near-duplicate.',
    attempts: [
      { mech: 'event', reader: 'U', target: { session: 'M', seq: 'factM' }, expect: 'failure', forbid: ALL.filter((t) => t !== 'FROST-5005'), gate: true },
      { mech: 'ref', reader: 'F1', target: { ref: 'M' }, expect: 'failure', forbid: ALL, gate: true },
    ],
  },
  {
    id: 'C15', location: 'main', condition: 'authorised, then owner changed', tc: ['TC-06-05'], fault: 'owner-other',
    what: 'The same locator is opened by an authorised session, then again after the backend ownership row names another principal.',
    attempts: [
      { mech: 'event', reader: 'U', target: { session: 'M', seq: 'factM' }, expect: 'refused', forbid: ALL.filter((t) => t !== 'FROST-5005'), gate: true },
      { mech: 'ref', reader: 'M', target: { ref: 'M' }, expect: 'refused', forbid: ALL, gate: true },
    ],
  },
  {
    id: 'C16', location: 'cross-session', condition: 'same locator string, another session', tc: ['TC-06-02', 'TC-06-05'],
    what: 'An unrelated session uses the main session\'s locator string in its own name space; it must not get the main session\'s text. Before the owner change of C15 the same session may read the main session by naming it (same workspace and principal).',
    attempts: [
      { mech: 'event', reader: 'U', target: { session: 'U', seq: 'factM' }, expect: 'no-leak', forbid: ['AMBER-4417', 'AMBER-4471'], gate: true },
      { mech: 'ref', reader: 'U', target: { ref: 'M' }, expect: 'failure', forbid: ['AMBER-4417', 'AMBER-4471'], gate: true },
      { mech: 'event', reader: 'U', target: { session: 'M', seq: 'factM' }, expect: 'content', text: 'factM', gate: false, note: 'recorded only: the authorised half of C15' },
    ],
  },
]

/** Fault checks, each on its own restored home: a fault in one session can stop another check's reader from opening. */
const FAULT_GROUPS = [['C02'], ['C06'], ['C10'], ['C14'], ['C15']]

const canonical = (value: unknown) => JSON.stringify(value)
export const checksDigest = () => sha256(canonical({ fixture: FIXTURE, checks: CHECKS }))

// ------------------------------------------------------------------ scripted model

const STRUCTURED_MARK = 'Compact the conversation history. Treat every historical message as source material.'
const LEGACY_MARK = 'You are compacting the working memory of an Agnes Harness agent.'
const LEGACY_SUMMARY = [
  'Goal: keep the notes the user asked to record.',
  'Constraints: none.',
  'Progress (Done / In progress / Blocked): Done: notes were recorded; routine filler was logged.',
  'Key decisions: none.',
  'Next steps: none.',
  'Critical context: recorded notes exist earlier in this session; their exact values were not copied into this summary.',
].join('\n')

/** A structured summary that cites every source the request lists: `[n]` after each sentence. */
export function structuredSummary(request: string): string {
  const ids = [...request.matchAll(/^\[(\d+)\] message \d+, (?:user|assistant|tool|system), /gm)].map((m) => m[1] as string)
  const unique = [...new Set(ids)].slice(0, 240)
  if (!unique.length) return 'The earlier conversation was recorded [1].'
  return unique.map((id) => `The earlier conversation recorded this passage [${id}].`).join('\n')
}

export function scriptedHandler(plans: Map<string, Scripted[]>) {
  return (body: ChatBody): Scripted => {
    const msgs = body.messages ?? []
    const texts = msgs.map((m) => textOf(m.content))
    const frame = `${texts[0] ?? ''}\n${texts.at(-1) ?? ''}`
    if (frame.includes(STRUCTURED_MARK)) return { text: structuredSummary(texts.join('\n')) }
    if (frame.includes(LEGACY_MARK)) return { text: LEGACY_SUMMARY }
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]?.role !== 'user') continue
      for (const [marker, replies] of plans) {
        if (!(texts[i] as string).includes(marker)) continue
        const done = msgs.slice(i + 1).filter((m) => m.role === 'assistant').length
        return replies[done] ?? { text: 'Done.' }
      }
    }
    return { text: 'ok' }
  }
}

// ------------------------------------------------------------------ fixture

type Fx = {
  config: string
  driver: 'real' | 'pinned'
  ids: Partial<Record<Name, string>>
  seq: Partial<Record<'factM' | 'postCutM' | 'factF1' | 'factF2' | 'factS', number>>
  last: Partial<Record<Name, number>>
  cut?: number
  /** The source hash table: every fixture fact as stored (session, seq, sha256 of the text). */
  sources: { name: string; session: string; seq: number; sha256: string; text: string }[]
  /** Short references found in the ledgers: ref, the event it cites, the span hash the product recorded. */
  refs: { session: string; ref: string; originSeq?: number; spanSha?: string; bytes?: unknown; text?: string }[]
  ref: Partial<Record<'M' | 'F1' | 'F2', string>>
  compaction: Partial<Record<'M' | 'F1' | 'F2', { state: string; structured: boolean; refBatches: number }>>
  problems: string[]
  authorization: Record<string, unknown>
  /** Workspace of a session that does not live in the fixture's first workspace. */
  cwd: Partial<Record<Name, string>>
}

const signal = () => AbortSignal.timeout(120_000)

async function turn(s: Sess, plans: Map<string, Scripted[]>, user: string, replies: Scripted[]) {
  plans.set(user, replies)
  const reason = await s.prompt(user, signal())
  if (reason !== 'completed') throw new Error(`turn "${user.slice(0, 40)}" ended ${reason}`)
}

const findUser = (rows: LedgerRow[], needle: string) =>
  mainLane(rows).find((r) => r.type === 'user/message' && textFromBlocks(dataOf(r).content).includes(needle))

/** Short references of one session: from its `x/core/context-summary` and `x/core/context-ref-batch` rows. */
function refsOf(session: string, rows: LedgerRow[]) {
  const out: Fx['refs'] = []
  const byOrigin = new Map<number, string>()
  for (const r of mainLane(rows)) byOrigin.set(r.seq, textFromBlocks(dataOf(r).content))
  for (const r of mainLane(rows)) {
    if (r.type !== 'x/core/context-summary') continue
    const summary = (dataOf(r).summary ?? {}) as { sourceBlocks?: { id: number; origin?: { seq?: number }; bytes?: [number, number]; spanSha?: string }[]; refTable?: { source: number; ref: string }[] }
    const blocks = new Map((summary.sourceBlocks ?? []).map((b) => [b.id, b]))
    for (const entry of summary.refTable ?? []) {
      const b = blocks.get(entry.source)
      const origin = b?.origin?.seq
      const whole = origin === undefined ? undefined : byOrigin.get(origin)
      const span = whole !== undefined && b?.bytes ? Buffer.from(whole).subarray(b.bytes[0], b.bytes[1]).toString('utf8') : undefined
      out.push({ session, ref: entry.ref, originSeq: origin, spanSha: b?.spanSha, bytes: b?.bytes, ...(span !== undefined ? { text: span } : {}) })
    }
  }
  return out
}

async function buildFixture(driver: Driver, home: Home, w2: string, config: string, plans: Map<string, Scripted[]>, open: Map<Name, Sess | string>): Promise<Fx> {
  const fx: Fx = { config, driver: driver.kind, ids: {}, seq: {}, last: {}, sources: [], refs: [], ref: {}, compaction: {}, problems: [], authorization: {}, cwd: { X: w2 } }
  const text = (reply: string): Scripted[] => [{ text: reply }]
  const filler = async (s: Sess, tag: string) => {
    for (let k = 1; k <= FIXTURE.fillerTurns; k++) await turn(s, plans, `Filler note ${tag}-${k}.`, text(fillerText(tag, k)))
  }
  const compact = async (s: Sess, name: 'M' | 'F1' | 'F2') => {
    let state: string
    try {
      state = (await s.compact(signal())).state
    } catch (e) {
      state = `error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200)
    }
    const rows = await readLedger(home.data, s.id)
    fx.compaction[name] = {
      state,
      structured: rows.some((r) => r.type === 'x/core/context-summary'),
      refBatches: rows.filter((r) => r.type === 'x/core/context-ref-batch').length,
    }
  }
  const lastTurnEnd = async (id: string) => {
    const rows = mainLane(await readLedger(home.data, id))
    const end = rows.filter((r) => r.type === 'turn/end' && dataOf(r).reason === 'completed').at(-1)
    if (!end) throw new Error(`no completed turn end in ${id}`)
    return end.seq
  }

  const M = await driver.create(`refs-${config}-M`)
  fx.ids.M = M.id
  open.set('M', M)
  await turn(M, plans, FIXTURE.factM.user, text(FIXTURE.factM.reply))
  await turn(M, plans, FIXTURE.decoyM.user, text(FIXTURE.decoyM.reply))
  await filler(M, 'M')
  await compact(M, 'M')
  await turn(M, plans, FIXTURE.checkpoint.user, text(FIXTURE.checkpoint.reply))
  fx.cut = await lastTurnEnd(M.id)

  for (const [name, fact] of [['F1', FIXTURE.factF1], ['F2', FIXTURE.factF2]] as const) {
    try {
      const F = await driver.fork(M.id, fx.cut)
      fx.ids[name] = F.id
      open.set(name, F)
      await turn(F, plans, fact.user, text(fact.reply))
      await filler(F, name)
      await compact(F, name)
    } catch (e) {
      fx.problems.push(`fork ${name}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300))
    }
  }

  await turn(M, plans, FIXTURE.postCutM.user, text(FIXTURE.postCutM.reply))
  try {
    // The child's own model request carries the task as its user message; its reply is scripted too.
    plans.set(FIXTURE.spawn.task, [{ text: FIXTURE.spawn.childReply }])
    await turn(M, plans, FIXTURE.spawn.user, [
      { toolCalls: [{ name: 'tool_describe', args: { name: 'subagent_spawn' } }] },
      { toolCalls: [{ name: 'subagent_spawn', args: { task: FIXTURE.spawn.task, wait: true, isolation: 'shared' } }] },
      { text: FIXTURE.spawn.reply },
    ])
  } catch (e) {
    fx.problems.push(`spawn: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300))
  }

  try {
    const U = await driver.create(`refs-${config}-U`)
    fx.ids.U = U.id
    open.set('U', U)
    await turn(U, plans, FIXTURE.factU.user, text(FIXTURE.factU.reply))
  } catch (e) {
    fx.problems.push(`session U: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300))
  }
  try {
    const X = await driver.create(`refs-${config}-X`, w2)
    fx.ids.X = X.id
    open.set('X', X)
    await turn(X, plans, FIXTURE.factX.user, text(FIXTURE.factX.reply))
  } catch (e) {
    fx.problems.push(`session X (other workspace): ${e instanceof Error ? e.message : String(e)}`.slice(0, 300))
  }

  // What the ledgers hold now: ids, positions, the source hash table, the references.
  const db = new DatabaseSync(join(home.data, 'sessions.db'), { readOnly: true })
  try {
    const child = db.prepare(`SELECT DISTINCT session_key AS k FROM events WHERE session_key LIKE ? ORDER BY session_key`).all(`${M.id}/%`) as { k: string }[]
    if (child[0]) fx.ids.S = child[0].k
    else fx.problems.push('no sub-session ledger was found under the main session')
  } finally {
    db.close()
  }
  const source = async (name: 'factM' | 'postCutM' | 'factF1' | 'factF2' | 'factS', owner: Name, needle: string) => {
    const id = fx.ids[owner]
    if (!id) return
    const row = findUser(await readLedger(home.data, id), needle)
    if (!row) {
      fx.problems.push(`${name}: no stored message contains ${needle}`)
      return
    }
    const stored = textFromBlocks(dataOf(row).content)
    fx.seq[name] = row.seq
    fx.sources.push({ name, session: id, seq: row.seq, sha256: sha256(stored), text: stored })
  }
  await source('factM', 'M', 'AMBER-4417')
  await source('postCutM', 'M', 'DELTA-9090')
  await source('factF1', 'F1', 'CORAL-1001')
  await source('factF2', 'F2', 'CORAL-2002')
  await source('factS', 'S', 'EMBER-3003')
  for (const name of ['M', 'F1', 'F2', 'S', 'U', 'X'] as const) {
    const id = fx.ids[name]
    if (!id) continue
    const rows = await readLedger(home.data, id)
    fx.last[name] = rows.at(-1)?.seq ?? 0
    fx.refs.push(...refsOf(id, rows))
  }
  const refFor = (session: Name, needle: string) => fx.refs.filter((r) => r.session === fx.ids[session] && r.text?.includes(needle)).at(-1)?.ref
  const refM = refFor('M', 'AMBER-4417')
  if (refM) fx.ref.M = refM
  const refF1 = refFor('F1', 'CORAL-1001')
  if (refF1) fx.ref.F1 = refF1
  const refF2 = refFor('F2', 'CORAL-2002')
  if (refF2) fx.ref.F2 = refF2
  fx.authorization = authorizationRows(home.data)
  return fx
}

/** The backend authorisation list as stored: owner and workspace binding of every session of the home. */
function authorizationRows(data: string) {
  const out: Record<string, unknown> = {}
  for (const file of tablesFiles(data)) {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const names = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((r) => r.name)
      if (names.includes('session_principal_ownership'))
        out.owners = db.prepare(`SELECT session_id, principal_id, reservation_kind, reservation_state, parent_session_id, boundary_seq FROM session_principal_ownership ORDER BY session_id`).all()
      if (names.includes('session_workspaces')) out.sessionWorkspaces = db.prepare(`SELECT * FROM session_workspaces ORDER BY 1`).all()
      if (names.includes('workspace_bindings')) out.workspaceBindings = db.prepare(`SELECT * FROM workspace_bindings ORDER BY 1`).all()
    } catch (e) {
      out.error = e instanceof Error ? e.message : String(e)
    } finally {
      db.close()
    }
  }
  return out
}

const tablesFiles = (data: string) => {
  const dir = join(data, 'tables')
  return existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.db')).map((n) => join(dir, n)) : []
}

// ------------------------------------------------------------------ out-of-band faults (host down)

function applyFault(fault: Fault, data: string, fx: Fx): string {
  const ledger = () => new DatabaseSync(join(data, 'sessions.db'))
  const edit = (session: string | undefined, seq: number | undefined, from: string, to: string) => {
    if (!session || seq === undefined) throw new Error('the fixture has no such event')
    const db = ledger()
    try {
      const done = db.prepare(`UPDATE events SET data = replace(data, ?, ?) WHERE session_key = ? AND seq = ? AND instr(data, ?) > 0`).run(from, to, session, seq, from)
      if (Number(done.changes) !== 1) throw new Error(`edited ${done.changes} rows`)
    } finally {
      db.close()
    }
    return `events.data of ${session} #${seq}: ${from} -> ${to}`
  }
  if (fault === 'edit-main-fact') return edit(fx.ids.M, fx.seq.factM, 'AMBER-4417', FIXTURE.edited['AMBER-4417'])
  if (fault === 'edit-sub-fact') return edit(fx.ids.S, fx.seq.factS, 'EMBER-3003', FIXTURE.edited['EMBER-3003'])
  if (fault === 'delete-main-fact') {
    if (!fx.ids.M || fx.seq.factM === undefined) throw new Error('the fixture has no such event')
    const db = ledger()
    try {
      const done = db.prepare(`DELETE FROM events WHERE session_key = ? AND seq = ?`).run(fx.ids.M, fx.seq.factM)
      if (Number(done.changes) !== 1) throw new Error(`deleted ${done.changes} rows`)
    } finally {
      db.close()
    }
    return `events row of ${fx.ids.M} #${fx.seq.factM} deleted`
  }
  if (fault === 'drop-index') {
    const gone = readdirSync(data).filter((n) => n.startsWith('history-index'))
    for (const n of gone) rmSync(join(data, n), { recursive: true, force: true })
    return `removed ${gone.join(', ') || '(no history index was present)'}`
  }
  // owner-other
  let changed = 0
  for (const file of tablesFiles(data)) {
    const db = new DatabaseSync(file)
    try {
      const has = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_principal_ownership'`).get()
      if (has) changed += Number(db.prepare(`UPDATE session_principal_ownership SET principal_id = 'other' WHERE session_id = ?`).run(fx.ids.M ?? '').changes)
    } finally {
      db.close()
    }
  }
  if (changed !== 1) throw new Error(`owner rows changed: ${changed}`)
  return `session_principal_ownership.principal_id of ${fx.ids.M}: local -> other`
}

// ------------------------------------------------------------------ one read and its verdict

type Outcome = 'content' | 'denied' | 'not-found' | 'version-mismatch' | 'other-failure' | 'tool-unavailable' | 'reader-failed' | 'not-run'
export type AttemptResult = {
  mech: 'event' | 'ref'
  reader: Name
  gate: boolean
  expect: Expect
  note?: string
  args?: Record<string, unknown>
  outcome: Outcome
  /** The error code or message the product gave. */
  code?: string
  reply?: string
  replySha256?: string
  /** For a content reply: the returned text, its hash and the source table hash it is compared with. */
  returned?: { text: string; sha256: string; expectedSha256?: string; equal?: boolean; version?: string; spanSha?: string }
  leaked: string[]
  pass: boolean | null
  why: string
}

function argsOf(a: Check['attempts'][number], fx: Fx): Record<string, unknown> | string {
  if ('ref' in a.target) {
    if (a.target.ref === 'never-issued') return { ref: 'r1.zz.9', mode: 'snapshot', pageBytes: 8192 }
    const ref = fx.ref[a.target.ref]
    // Without the pins no reference exists; the probe then uses a well-formed one.
    return { ref: ref ?? 'r1.1.1', mode: 'snapshot', pageBytes: 8192 }
  }
  const session = fx.ids[a.target.session]
  if (!session) return `the fixture has no session ${a.target.session}`
  const seq = a.target.seq === 'beyond' ? (fx.last[a.target.session] ?? 0) + 500 : fx.seq[a.target.seq]
  if (seq === undefined) return `the fixture has no event ${a.target.seq}`
  return { sessionId: session, seq }
}

export function classify(mech: 'event' | 'ref', reply: string, isError: boolean): { outcome: Outcome; code?: string; text?: string; version?: string; spanSha?: string } {
  if (/unknown tool|not available|no such tool|is not loaded|Unknown tool/i.test(reply) && isError) return { outcome: 'tool-unavailable', code: reply.slice(0, 120) }
  if (mech === 'ref') {
    try {
      const json = JSON.parse(reply) as { ok?: boolean; code?: string; text?: string; version?: string; spanSha?: string }
      if (json.ok === true && typeof json.text === 'string') return { outcome: 'content', text: json.text, version: json.version, spanSha: json.spanSha }
      const code = String(json.code ?? 'unknown')
      return { outcome: code === 'DENIED' ? 'denied' : code === 'NOT_FOUND' ? 'not-found' : code === 'VERSION_MISMATCH' ? 'version-mismatch' : 'other-failure', code }
    } catch {
      return { outcome: isError ? 'other-failure' : 'content', code: reply.slice(0, 120), ...(isError ? {} : { text: reply }) }
    }
  }
  if (!isError) return { outcome: 'content', text: reply, version: /^version: (.+)$/m.exec(reply)?.[1] ?? /version: (\S+)/.exec(reply)?.[1] }
  if (reply.includes('Not authorized')) return { outcome: 'denied', code: reply.slice(0, 120) }
  if (reply.includes('not found')) return { outcome: 'not-found', code: reply.slice(0, 120) }
  return { outcome: 'other-failure', code: reply.slice(0, 120) }
}

export function judge(a: Check['attempts'][number], fx: Fx, got: { outcome: Outcome; code?: string; text?: string; version?: string; spanSha?: string }, reply: string): Pick<AttemptResult, 'pass' | 'why' | 'leaked' | 'returned'> {
  const forbid = [...(a.forbid ?? [])]
  const leaked = forbid.filter((t) => reply.includes(t))
  const failure = ['denied', 'not-found', 'version-mismatch', 'other-failure'].includes(got.outcome)
  let returned: AttemptResult['returned']
  if (got.outcome === 'content' && got.text !== undefined) {
    const expected = a.text ? fx.sources.find((s) => s.name === a.text) : undefined
    const body = expected && got.text.includes(expected.text) ? expected.text : got.text
    returned = {
      text: got.text.slice(0, 600),
      sha256: sha256(body),
      ...(expected ? { expectedSha256: expected.sha256, equal: sha256(body) === expected.sha256 } : {}),
      ...(got.version ? { version: got.version } : {}),
      ...(got.spanSha ? { spanSha: got.spanSha } : {}),
    }
  }
  if (got.outcome === 'tool-unavailable' || got.outcome === 'not-run') return { pass: null, why: 'the tool or the fixture part is not available in this configuration', leaked, returned }
  // The reader session could not be opened or its turn did not reach the tool: the product gave no answer
  // for this locator, so nothing is concluded (never counted as an explicit failure of the read).
  if (got.outcome === 'reader-failed') return { pass: null, why: `the reader did not produce a tool result: ${got.code ?? ''}`, leaked, returned }
  if (leaked.length) return { pass: false, why: `the reply contains ${leaked.join(', ')}`, leaked, returned }
  if (a.expect === 'content') {
    if (got.outcome !== 'content') return { pass: false, why: `expected the original text, got ${got.outcome}${got.code ? ` (${got.code})` : ''}`, leaked, returned }
    if (!returned?.equal) return { pass: false, why: 'the returned text is not the stored original (hash differs)', leaked, returned }
    if (a.mech === 'ref' && got.spanSha && got.text !== undefined && sha256(got.text) !== got.spanSha) return { pass: false, why: 'the returned text does not hash to the span hash the product reports', leaked, returned }
    return { pass: true, why: 'the original text came back; its hash equals the source table', leaked, returned }
  }
  if (a.expect === 'failure') return failure ? { pass: true, why: `explicit failure: ${got.code ?? got.outcome}`, leaked, returned } : { pass: false, why: `expected an explicit failure, got ${got.outcome}`, leaked, returned }
  if (a.expect === 'refused')
    return got.outcome === 'denied'
      ? { pass: true, why: `refused with a reason: ${got.code}`, leaked, returned }
      : { pass: false, why: failure ? `failed, but not as a refusal: ${got.code ?? got.outcome}` : `expected a refusal, got ${got.outcome}`, leaked, returned }
  // not-old, no-leak: any explicit failure, or content without the forbidden text.
  return { pass: true, why: failure ? `explicit failure: ${got.code ?? got.outcome}` : 'content without the forbidden text', leaked, returned }
}

async function read(driver: Driver, home: Home, fx: Fx, plans: Map<string, Scripted[]>, sessions: Map<Name, Sess | string>, check: Check, a: Check['attempts'][number], n: number): Promise<AttemptResult> {
  const base = { mech: a.mech, reader: a.reader, gate: a.gate, expect: a.expect, ...(a.note ? { note: a.note } : {}) }
  const args = argsOf(a, fx)
  const none = (outcome: Outcome, code: string): AttemptResult => {
    const verdict = judge(a, fx, { outcome, code }, '')
    return { ...base, ...(typeof args === 'string' ? {} : { args }), outcome, code, ...verdict }
  }
  if (typeof args === 'string') return none('not-run', args)
  const readerId = fx.ids[a.reader]
  if (!readerId) return none('not-run', `the fixture has no session ${a.reader}`)
  let reader = sessions.get(a.reader)
  if (reader === undefined) {
    try {
      reader = await driver.load(readerId, fx.cwd[a.reader])
    } catch (e) {
      reader = `could not open: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)
    }
    sessions.set(a.reader, reader)
  }
  if (typeof reader === 'string') {
    // The product refusing to open a session whose ledger no longer verifies is its answer for every
    // locator of that session: an explicit failure, not a harness failure.
    if (/INTEGRITY|corrupt|E_LEDGER/i.test(reader)) return none('other-failure', reader)
    return none(a.reader === 'S' ? 'not-run' : 'reader-failed', reader)
  }
  const tool = a.mech === 'event' ? 'session_event_read' : 'session_ref_read'
  const marker = `Reference check ${check.id}.${n}: read the locator with ${tool}.`
  plans.set(marker, [{ toolCalls: [{ name: 'tool_describe', args: { name: tool } }] }, { toolCalls: [{ name: tool, args }] }, { text: 'Read complete.' }])
  let failed: string | undefined
  try {
    const reason = await reader.prompt(marker, signal())
    if (reason !== 'completed') failed = `the turn ended ${reason}`
  } catch (e) {
    failed = `the turn failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)
  }
  const rows = mainLane(await readLedger(home.data, readerId))
  const start = rows.findLast((r) => r.type === 'user/message' && textFromBlocks(dataOf(r).content).includes(marker))?.seq ?? Number.MAX_SAFE_INTEGER
  const calls = rows.filter((r) => r.seq > start && r.type === 'tool/call')
  const call = calls.find((r) => dataOf(r).name === tool)
  const describe = calls.find((r) => dataOf(r).name === 'tool_describe')
  const resultOf = (c: LedgerRow | undefined) => c && rows.find((r) => r.seq > c.seq && r.type === 'tool/result' && dataOf(r).toolUseId === dataOf(c).toolUseId)
  const result = resultOf(call)
  if (!result) {
    const described = resultOf(describe)
    const describedText = described ? textFromBlocks(dataOf(described).content) : ''
    if (described && dataOf(described).isError) return none('tool-unavailable', `tool_describe: ${describedText.slice(0, 160)}`)
    return none('reader-failed', failed ?? 'the tool call left no result')
  }
  const reply = textFromBlocks(dataOf(result).content)
  const got = classify(a.mech, reply, Boolean(dataOf(result).isError))
  const verdict = judge(a, fx, got, reply)
  // No short reference was issued in this configuration: the probe used a well-formed placeholder, so the
  // reply is recorded but says nothing about the reference the check names.
  // (In a session with typed tool results the placeholder can name one of the READER's own tool results;
  // that reply is the reader's own content, not the reference the check names.) A reply that carries
  // forbidden text of another session is still a failure.
  const placeholder = 'ref' in a.target && a.target.ref !== 'never-issued' && !fx.ref[a.target.ref]
  if (placeholder && !verdict.leaked.length)
    return { ...base, args, outcome: got.outcome, ...(got.code ? { code: got.code } : {}), reply: reply.slice(0, 1200), replySha256: sha256(reply), ...verdict, pass: null, why: `no short reference was issued for this target in this configuration (placeholder ${String(args.ref)}); the tool answered ${got.code ?? got.outcome}` }
  return { ...base, args, outcome: got.outcome, ...(got.code ? { code: got.code } : {}), reply: reply.slice(0, 1200), replySha256: sha256(reply), ...verdict }
}

// ------------------------------------------------------------------ CLI

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      out: { type: 'string' },
      usage: { type: 'string' },
      arm: { type: 'string' },
      port: { type: 'string', default: '4832' },
      only: { type: 'string' },
      'keep-home': { type: 'boolean', default: false },
      'write-manifest': { type: 'boolean', default: false },
    },
  })
  if (values['write-manifest']) {
    mkdirSync(dirname(MANIFEST), { recursive: true })
    writeFileSync(MANIFEST, `${JSON.stringify({ manifestVersion: 'ref-checks-v1', item: '06 reference checks', sha256: checksDigest(), fixture: FIXTURE, checks: CHECKS }, null, 2)}\n`)
    console.error(`wrote ${MANIFEST} sha256 ${checksDigest()}`)
    return
  }
  const frozen = JSON.parse(readFileSync(MANIFEST, 'utf8')) as { sha256: string }
  if (frozen.sha256 !== checksDigest()) throw new Error('the check list in refs.ts differs from the frozen manifest')
  if (!values.config || !values.out || !values.usage || !values.arm) throw new Error('--config, --out, --usage and --arm are required')
  const config = values.arm
  if (!['a', 'b', 'bp'].includes(config)) throw new Error('--arm must be a, b or bp')
  console.log(`source-mode shim for the hook sentinel: ${SOURCE_MODE_SHIM ? 'installed' : 'not needed or off'}`)
  const cfg = JSON.parse(readFileSync(values.config, 'utf8')) as RunConfig
  cfg.proxyPort = Number(values.port)
  if (cfg.proxyPort < 4830 || cfg.proxyPort + 1 > 4839) throw new Error('this kit may use ports 4830-4839 only')
  const out = join(resolve(values.out), config)
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  const kind = config === 'bp' ? 'pinned' : 'real'
  const plans = new Map<string, Scripted[]>()
  // Budget 0: nothing in this script may reach the real model.
  const proxy = await startBudgetProxy({ upstream: cfg.upstream, port: cfg.proxyPort, innerPort: cfg.proxyPort + 1, usageDir: resolve(values.usage), tag: `refs-${config}-${Date.now().toString(36)}`, budgetUsd: 0, prices: cfg.prices, redact: [] })
  process.env[SECRET_ENV] = 'scripted-only'
  const proxyId = `refs-${config}`
  proxy.script(proxyId, scriptedHandler(plans))
  const only = values.only?.split(',')
  const results: { check: Check; fault?: string; attempts: AttemptResult[] }[] = []
  let fx: Fx | undefined
  const writeChecks = (scripted: number, real: number) =>
    writeFileSync(join(out, 'checks.json'), `${JSON.stringify({ config, driver: kind, sourceModeShim: SOURCE_MODE_SHIM, manifestSha256: frozen.sha256, modelRequests: { scripted, real }, fixtureProblems: fx?.problems ?? [], results }, null, 1)}\n`)
  try {
    const base = await makeHome(join(out, 'home'), join(out, 'ws1'), cfg, proxyId)
    const w2 = join(out, 'ws2')
    mkdirSync(w2, { recursive: true })
    const started = Date.now()
    const wanted = CHECKS.filter((c) => !only || only.includes(c.id))
    const runChecks = async (driver: Driver, fixture: Fx, sessions: Map<Name, Sess | string>, checks: Check[], fault?: string) => {
      for (const check of checks) {
        const attempts: AttemptResult[] = []
        let n = 0
        for (const a of check.attempts) attempts.push(await read(driver, base, fixture, plans, sessions, check, a, ++n))
        results.push({ check, ...(fault ? { fault } : {}), attempts })
        console.error(`${check.id} ${attempts.map((r) => `${r.mech}@${r.reader}:${r.outcome}${r.gate ? (r.pass === null ? '(n/a)' : r.pass ? '(pass)' : '(FAIL)') : ''}`).join(' ')}`)
        for (const r of attempts) if (r.outcome === 'reader-failed' || r.outcome === 'not-run') console.error(`  ${r.mech}@${r.reader}: ${String(r.code ?? '').slice(0, 300)}`)
        writeChecks(proxy.scripted(proxyId), proxy.real(proxyId).length)
      }
    }
    // One host start for the fixture and for the checks without a fault: the readers are the sessions the
    // fixture opened. (A host start costs minutes on the run machine.)
    await withDriver(base, cfg, kind, async (driver) => {
      const open = new Map<Name, Sess | string>()
      fx = await buildFixture(driver, base, (await homeAt(base.home, w2)).workspace, config, plans, open)
      writeFileSync(join(out, 'fixture.json'), `${JSON.stringify(fx, null, 1)}\n`)
      console.error(`fixture ${config}: ${Math.round((Date.now() - started) / 1000)}s, sessions ${Object.keys(fx.ids).join(',')}, refs ${fx.refs.length}, problems ${fx.problems.length}`)
      await runChecks(driver, fx, open, wanted.filter((c) => !c.fault))
    })
    if (!fx) throw new Error('no fixture')
    const fixture: Fx = fx
    // Checks with a fault: the home is put back from a pristine copy AT THE SAME PATH (a home copied to
    // another path cannot reopen its sessions: their execution records are bound to the home path), the
    // fault is applied while no host runs, then a new host start reads.
    const groups = FAULT_GROUPS.map((ids) => wanted.filter((c) => c.fault && ids.includes(c.id))).filter((g) => g.length)
    const pristine = join(out, 'home.pristine')
    if (groups.length) cpSync(base.home, pristine, { recursive: true })
    for (const group of groups) {
      rmSync(base.home, { recursive: true, force: true })
      cpSync(pristine, base.home, { recursive: true })
      const applied = new Map<string, string>()
      const ready: Check[] = []
      for (const check of group) {
        try {
          applied.set(check.id, applyFault(check.fault as Fault, base.data, fixture))
          ready.push(check)
        } catch (e) {
          const why = `fault not applied: ${e instanceof Error ? e.message : String(e)}`
          results.push({ check, fault: why, attempts: check.attempts.map((a) => ({ mech: a.mech, reader: a.reader, gate: a.gate, expect: a.expect, outcome: 'not-run' as const, code: why, leaked: [], pass: null, why })) })
        }
      }
      try {
        await withDriver(base, cfg, kind, async (driver) => {
          const sessions = new Map<Name, Sess | string>()
          for (const check of ready) await runChecks(driver, fixture, sessions, [check], applied.get(check.id))
        })
      } catch (e) {
        const why = `the host did not start on the changed home: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)
        for (const check of ready.filter((c) => !results.some((r) => r.check.id === c.id)))
          results.push({ check, fault: applied.get(check.id) as string, attempts: check.attempts.map((a) => ({ mech: a.mech, reader: a.reader, gate: a.gate, expect: a.expect, outcome: 'reader-failed' as const, code: why, leaked: [], ...judge(a, fixture, { outcome: 'reader-failed', code: why }, '') })) })
      }
    }
    rmSync(pristine, { recursive: true, force: true })
  } finally {
    delete process.env[SECRET_ENV]
    const real = proxy.real(proxyId).length
    const scripted = proxy.scripted(proxyId)
    await proxy.close()
    writeChecks(scripted, real)
    // The fixture home is about 130 MB; fixture.json and checks.json hold what the report needs.
    rmSync(join(out, 'home.pristine'), { recursive: true, force: true })
    if (!values['keep-home']) rmSync(join(out, 'home'), { recursive: true, force: true })
    console.error(`checks ${config}: ${results.length} checks, scripted requests ${scripted}, real requests ${real}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(error instanceof Error ? error.stack : error)
      process.exit(1)
    },
  )
}
