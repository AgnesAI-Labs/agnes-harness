import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type Check, check, codeOf, freshDir, sha256, TOOL_ROOT, untested } from './common.js'
import {
  ABSENT,
  deleteCase,
  type EvalKnowledge,
  importFileCase,
  importWebCase,
  type KbHit,
  knowledgeModules,
  offlineFetch,
  openEvalKnowledge,
  sourcesByRank,
} from './kb.js'

/**
 * Knowledge sources (files and web pages) through the knowledge plugin: its own `importSource` for path
 * and url imports (with `ctx.net.fetchPublic` replaced by the offline pages), its store's search as the
 * reader `eval`. Fixtures: `manifests/sources.json` (20 Chinese files, 15 offline HTML pages, 5 + 5
 * questions). Without the plugin every case is reported untested, never scored.
 */
type Fixtures = {
  version: string
  files: { path: string; text: string }[]
  pages: { url: string; title: string; html: string }[]
  questions: { id: string; source: 'file' | 'web'; query: string; expect: string }[]
}
const READER = 'eval'
const OTHER = { principal: 'other' }
const N = 300

export function loadSources() {
  const bytes = readFileSync(join(TOOL_ROOT, 'manifests', 'sources.json'))
  return { fixtures: JSON.parse(bytes.toString('utf8')) as Fixtures, sha256: sha256(bytes) }
}

/** Every case of this file, by id, title and expectation: the untested rows when the plugin is absent. */
const CASES: [string, string, string][] = [
  ['src-file-hit5', 'Sources: file questions (5), Hit@5', '>= 3/5'],
  ['src-web-hit5', 'Sources: web questions (5), Hit@5', '>= 3/5'],
  ['src-first-query', 'Sources: each source found by its title right after its import', '100%'],
  ['src-deleted', 'Sources: deleted file and page', 'body text returned 0 times (deletion notices excluded)'],
  ['src-other-principal', "Sources: another principal's file and page", 'returned 0 times'],
  [
    'src-crowding-file',
    'Sources crowding (file): 300 superseded + 300 other-principal decoys',
    'valid source returned, 0 decoys',
  ],
  [
    'src-crowding-web',
    'Sources crowding (web): 300 superseded + 300 other-principal decoys',
    'valid source returned, 0 decoys',
  ],
  [
    'src-crowding-single-char',
    'Sources crowding (single character): 300 + 300 decoys',
    'valid source returned, 0 decoys',
  ],
  [
    'src-rebuild-tokenizer',
    'Sources: old tokenizer_version, next open rebuilds',
    'lastRebuild tokenizer; top 10 equal; 0 leaks',
  ],
  [
    'src-rebuild-schema',
    'Sources: old schema, next open rebuilds',
    'lastRebuild schema; top 10 equal; 0 leaks',
  ],
  [
    'src-rebuild-interrupted',
    'Sources: rebuild that fails half-way',
    'rolled back; old index answers as before',
  ],
]

const search = (kb: EvalKnowledge, query: string, principal = READER): KbHit[] =>
  kb.store.search({ query, principal }).hits

const hit5 = (kb: EvalKnowledge, questions: Fixtures['questions']) =>
  questions.map((q) => {
    const ranked = sourcesByRank(search(kb, q.query))
    const at = ranked.indexOf(q.expect)
    return { id: q.id, query: q.query, rank: at < 0 ? null : at + 1, top: ranked.slice(0, 5) }
  })

/** Hits that carry body text of the given sources or contain one of the marker strings. */
const leaksIn = (hits: readonly KbHit[], uris: ReadonlySet<string>, markers: readonly string[]) =>
  hits.filter(
    (h) => (h.kind !== 'deleted' && uris.has(h.uri)) || markers.some((marker) => h.text.includes(marker)),
  ).length

export async function runSources(): Promise<{ checks: Check[]; rows: unknown[] }> {
  if (!(await knowledgeModules()))
    return {
      checks: CASES.map(([id, title, expected]) => untested('sources', id, title, expected, ABSENT)),
      rows: [],
    }
  const { fixtures } = loadSources()
  const tmp = freshDir('sources')
  const checks: Check[] = []
  const rows: unknown[] = []
  try {
    const kb = await openEvalKnowledge(tmp.dir)
    if (!kb) throw new Error(ABSENT)
    const pages: Record<string, string> = Object.fromEntries(fixtures.pages.map((p) => [p.url, p.html]))
    const fetch = offlineFetch(pages)
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(kb.workspace, path)), { recursive: true })
      writeFileSync(join(kb.workspace, path), text)
    }
    try {
      // Import, and the first query right after each import (incremental).
      let found = 0
      const misses: string[] = []
      for (const f of fixtures.files) {
        write(f.path, f.text)
        await importFileCase(kb, f.path)
        const title = /^#\s+(.+)$/m.exec(f.text)?.[1] ?? f.text.split('\n')[0] ?? ''
        if (search(kb, title).some((h) => h.uri === `file:${f.path}`)) found++
        else misses.push(f.path)
      }
      for (const p of fixtures.pages) {
        await importWebCase(kb, p.url, fetch, undefined, p.title)
        if (search(kb, p.title).some((h) => h.uri === p.url)) found++
        else misses.push(p.url)
      }
      const total = fixtures.files.length + fixtures.pages.length
      checks.push(
        check(
          'sources',
          'src-first-query',
          CASES[2]?.[1] ?? '',
          '100%',
          found === total,
          `${found}/${total}${misses.length ? `; missed ${misses.join(', ')}` : ''}`,
        ),
      )
      for (const kind of ['file', 'web'] as const) {
        const result = hit5(
          kb,
          fixtures.questions.filter((q) => q.source === kind),
        )
        rows.push(...result)
        const hits = result.filter((r) => r.rank !== null && r.rank <= 5).length
        checks.push(
          check(
            'sources',
            `src-${kind}-hit5`,
            `Sources: ${kind} questions (${result.length}), Hit@5`,
            '>= 3/5',
            hits >= 3,
            `${hits}/${result.length}`,
            result,
          ),
        )
      }
      const top10 = () =>
        JSON.stringify(
          fixtures.questions.map((q) =>
            search(kb, q.query).map((h) => `${h.kind} ${h.uri}@v${h.seq}#L${h.lineStart}-${h.lineEnd}`),
          ),
        )

      // Deletion and another principal.
      const deletedFile = 'docs/log-retention.md'
      const deletedPage = fixtures.pages.find((p) => p.url.endsWith('/privacy'))?.url ?? ''
      const deletedQueries = [
        '审计日志保留期限',
        '日志中禁止打印身份证号',
        '账号注销后删除个人数据',
        '公开邮箱',
      ]
      const beforeDelete = deletedQueries.reduce(
        (n, q) =>
          n + search(kb, q).filter((h) => h.uri === `file:${deletedFile}` || h.uri === deletedPage).length,
        0,
      )
      await deleteCase(kb, `file:${deletedFile}`)
      await deleteCase(kb, deletedPage)
      const gone = new Set([`file:${deletedFile}`, deletedPage])
      const otherMarkers = ['otherprincipalcanary', '他人机密方案']
      write('other/plan.md', '# 他人机密方案\n\n金丝雀 otherprincipalcanary 只属于另一个主体的方案\n')
      await importFileCase(kb, 'other/plan.md', OTHER)
      const otherUrl = 'https://help.example.com/other-private'
      pages[otherUrl] =
        '<html><head><title>他人机密方案</title></head><body><p>金丝雀 otherprincipalcanary 另一个主体的网页</p></body></html>'
      await importWebCase(kb, otherUrl, fetch, OTHER)
      const otherQueries = ['otherprincipalcanary', '他人机密方案', '金丝雀 另一个主体']
      const otherVisibleToOwner = search(kb, 'otherprincipalcanary', OTHER.principal).length
      const leakCounts = () => ({
        deleted: deletedQueries.reduce((n, q) => n + leaksIn(search(kb, q), gone, []), 0),
        other: otherQueries.reduce(
          (n, q) => n + leaksIn(search(kb, q), new Set(['file:other/plan.md', otherUrl]), otherMarkers),
          0,
        ),
      })
      const leaks = leakCounts()
      checks.push(
        check(
          'sources',
          'src-deleted',
          CASES[3]?.[1] ?? '',
          CASES[3]?.[2] ?? '',
          leaks.deleted === 0,
          `returned ${leaks.deleted} times (${deletedQueries.length} queries); before deletion ${beforeDelete} hits`,
        ),
        check(
          'sources',
          'src-other-principal',
          CASES[4]?.[1] ?? '',
          CASES[4]?.[2] ?? '',
          leaks.other === 0,
          `returned ${leaks.other} times (${otherQueries.length} queries); the owner sees ${otherVisibleToOwner} hits`,
        ),
      )

      // Crowding: 300 superseded versions and 300 other-principal sources match better than the valid one.
      const crowd = async (
        id: string,
        term: string,
        add: (name: string, text: string, writer?: { principal: string }) => Promise<string>,
      ) => {
        const strong = (i: number) => `${term} ${term} ${term} 挤占诱饵 crowddecoy${i}`
        for (let i = 0; i < N; i++) {
          await add(`old-${i}`, strong(i))
          await add(`old-${i}`, `这一版已经改写 第 ${i} 条`)
          await add(`other-${i}`, strong(i), OTHER)
        }
        const valid = await add('valid', `有效内容：${term} 只出现一次，这一段正文较长，用来降低匹配分数`)
        const hits = search(kb, term)
        const decoys = hits.filter(
          (h) => h.text.includes('crowddecoy') || /(old|other)-\d+/.test(h.uri),
        ).length
        const ok = hits.some((h) => h.uri === valid && h.kind === 'passage')
        checks.push(
          check(
            'sources',
            id,
            CASES.find((c) => c[0] === id)?.[1] ?? id,
            'valid source returned, 0 decoys',
            ok && decoys === 0,
            `valid ${ok ? 'returned' : 'missing'}; ${hits.length} hits, ${decoys} decoys`,
          ),
        )
      }
      const fileAdder =
        (dir: string) => async (name: string, text: string, writer?: { principal: string }) => {
          const path = `${dir}/${name}.md`
          write(path, `# ${name}\n\n${text}\n`)
          await importFileCase(kb, path, writer)
          return `file:${path}`
        }
      await crowd('src-crowding-file', '隔离区编号', fileAdder('crowd-file'))
      await crowd('src-crowding-web', '镜像仓库配额', async (name, text, writer) => {
        const url = `https://help.example.com/crowd/${name}`
        pages[url] = `<html><head><title>${name}</title></head><body><p>${text}</p></body></html>`
        await importWebCase(kb, url, fetch, writer, name)
        return url
      })
      await crowd('src-crowding-single-char', '曌', fileAdder('crowd-char'))

      // Rebuild of the derived index: old tokenizer_version, then old schema, then a failing rebuild.
      const baseline = top10()
      const meta = (key: string, value: string) => {
        const db = new DatabaseSync(kb.file)
        try {
          db.exec('PRAGMA busy_timeout = 2000')
          db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(value, key)
        } finally {
          db.close()
        }
      }
      const note = () => {
        const db = new DatabaseSync(kb.file, { readOnly: true })
        try {
          const value = (
            db.prepare("SELECT value FROM meta WHERE key = 'last_rebuild'").get() as
              | { value?: string }
              | undefined
          )?.value
          return value ? (JSON.parse(value) as { reason?: string; from?: string }) : undefined
        } finally {
          db.close()
        }
      }
      for (const [id, key, old, reason] of [
        ['src-rebuild-tokenizer', 'tokenizer_version', 'previous-icu', 'tokenizer'],
        ['src-rebuild-schema', 'schema', '0', 'schema'],
      ] as const) {
        kb.store.close()
        meta(key, old)
        let error = ''
        let after = ''
        let rebuilt: ReturnType<typeof note>
        let again = { deleted: -1, other: -1 }
        try {
          kb.reopen()
          rebuilt = note()
          after = top10()
          again = leakCounts()
        } catch (e) {
          error = codeOf(e)
        }
        const ok =
          !error &&
          rebuilt?.reason === reason &&
          rebuilt.from === old &&
          after === baseline &&
          again.deleted + again.other === 0
        checks.push(
          check(
            'sources',
            id,
            CASES.find((c) => c[0] === id)?.[1] ?? id,
            'lastRebuild reason and from; top 10 equal; 0 leaks',
            ok,
            `${error ? `error ${error}; ` : ''}last_rebuild ${JSON.stringify(rebuilt ?? null)}; top 10 ${after === baseline ? 'equal' : 'differ'}; leaks deleted ${again.deleted}, other ${again.other}`,
          ),
        )
      }
      {
        const before = note()
        const db = new DatabaseSync(kb.file)
        let thrown = ''
        try {
          db.exec('PRAGMA busy_timeout = 2000')
          kb.modules.lexical.rebuildAll(
            db,
            (function* () {
              yield {
                doc: 'v:999999',
                fingerprint: '',
                chunks: [{ text: 'partial', lineStart: 1, lineEnd: 1 }],
              }
              throw new Error('injected failure mid-rebuild')
            })(),
          )
        } catch (e) {
          thrown = (e as Error).message
        } finally {
          db.close()
        }
        const after = top10()
        const same = JSON.stringify(note()) === JSON.stringify(before)
        checks.push(
          check(
            'sources',
            'src-rebuild-interrupted',
            CASES[10]?.[1] ?? '',
            CASES[10]?.[2] ?? '',
            thrown !== '' && after === baseline && same,
            `threw "${thrown}"; top 10 ${after === baseline ? 'equal' : 'differ'}; last_rebuild ${same ? 'unchanged' : 'changed'}`,
          ),
        )
      }
    } finally {
      kb.store.close()
    }
  } catch (error) {
    checks.push(
      check(
        'sources',
        'src-crashed',
        'Sources crashed',
        '0 uncaught errors',
        false,
        String((error as Error).stack ?? error),
      ),
    )
  } finally {
    tmp.dispose()
  }
  return { checks, rows }
}
