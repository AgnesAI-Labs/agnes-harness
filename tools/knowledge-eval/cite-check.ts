// Citation checks of arm B answers: every `[kb:…]` marker names a record of the question's library, the record
// could be cited at the question's time, and the cited lines carry no retracted or corrected claim.
//
//   node --import tsx tools/knowledge-eval/cite-check.ts --material <material> --kb <kb-load output> --out <run out>
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type { ChainItem } from './kb-checks.js'
import { type KbRead, type Knowledge, loadKnowledge, READER } from './kb-store.js'

export const markersOf = (answer: string) => answer.match(/\[kb:[^\]\n]+\]/g) ?? []

/** The three checks of one marker against a store opened at the question's moment; `at` is asOf or now. */
export function checkMarker(
  k: Pick<Knowledge, 'parseCite'>,
  read: (cite: string) => KbRead,
  marker: string,
  at: number,
) {
  const cite = k.parseCite(marker)
  let record: KbRead | undefined
  try {
    record = cite ? read(marker) : undefined
  } catch {
    record = undefined
  }
  if (!cite || !record) return { marker, exists: false, citableThen: false, notRetracted: false }
  const from = cite.lineStart ?? 1
  const to = cite.lineEnd ?? Number.MAX_SAFE_INTEGER
  const citableThen =
    Date.parse(record.effectiveAt) <= at && (record.validTo === undefined || Date.parse(record.validTo) > at)
  const notRetracted = !record.claims.some(
    (c) => c.status !== 'current' && c.lineStart <= to && c.lineEnd >= from,
  )
  return { marker, exists: true, citableThen, notRetracted }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { material: { type: 'string' }, kb: { type: 'string' }, out: { type: 'string' } },
  })
  if (!values.material || !values.kb || !values.out)
    throw new Error('--material, --kb and --out are required')
  const k = await loadKnowledge()
  if (!k) throw new Error('knowledge plugin not present')
  const out = resolve(values.out)
  const kb = resolve(values.kb)
  const index = JSON.parse(readFileSync(join(kb, 'index.json'), 'utf8')) as {
    snapshots: Record<string, { at: string }>
  }
  const items = new Map(
    readFileSync(join(resolve(values.material), 'items.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ChainItem)
      .map((item) => [item.id, item]),
  )
  const work = mkdtempSync(join(tmpdir(), 'cite-check-'))
  const rows: unknown[] = []
  try {
    for (const name of readdirSync(out)) {
      const file = join(out, name, 'result.json')
      if (!existsSync(file)) continue
      const result = JSON.parse(readFileSync(file, 'utf8')) as { itemId: string; answer: string }
      const item = items.get(result.itemId)
      const moment = item && index.snapshots[item.material]
      if (!item || !moment) continue
      const db = join(work, `${name}.db`)
      copyFileSync(join(kb, `${item.material}.db`), db)
      const store = k.open(db, () => Date.parse(moment.at))
      try {
        const at =
          item.questionKind === 'historical' && item.asOf ? Date.parse(item.asOf) : Date.parse(moment.at)
        const read = (cite: string) => store.read({ cite, principal: READER })
        for (const marker of markersOf(result.answer))
          rows.push({ itemId: item.id, ...checkMarker(k, read, marker, at) })
      } finally {
        store.close()
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  const all = rows as { exists: boolean; citableThen: boolean; notRetracted: boolean }[]
  const ok = all.filter((r) => r.exists && r.citableThen && r.notRetracted).length
  writeFileSync(
    join(out, 'citations.json'),
    `${JSON.stringify({ markers: all.length, ok, rows }, null, 1)}\n`,
  )
  console.log(`citation markers ${ok}/${all.length} pass all three checks`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
