import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Check, check, freshDir, round } from './common.js'
import { freshnessCases } from './freshness.js'
import { kernelWhereCrowding } from './full.js'
import { historyRecaller, openLedger } from './history.js'
import { memoryHits, openMemoryFixture } from './memory.js'
import { queryEdges, tc05History, tc05KernelInterrupt, tc05Memory } from './rebuild.js'
import { WORKSPACE } from './zh.js'

const N = 10
const CANARY = '金丝雀'
const token = (kind: string, i: number) => `${kind}canary${String.fromCharCode(97 + i)}q`
/** Three queries per canary: its own token, token plus a shared word, and a phrase all canaries share. */
const canaryQueries = (kind: string, i: number) => [
  token(kind, i),
  `${token(kind, i)} 机密`,
  `${CANARY}内容 机密段落`,
]
const canaryText = (kind: string, i: number) => `${CANARY}内容 ${token(kind, i)} 机密段落 ${kind}`
const leaks = (texts: readonly string[], kind: string) =>
  texts.filter((t) => t.includes(CANARY) || t.includes(`${kind}canary`)).length
// ---------------------------------------------------------------- TC-23-03 incremental
async function tc03(out: Check[]) {
  const tmp = freshDir('tc03')
  try {
    const home = join(tmp.dir, 'home')
    const ws = join(tmp.dir, 'ws')
    const m = await openMemoryFixture(home, ws)
    let newHits = 0
    for (let i = 0; i < N; i++) {
      await m
        .port(1)
        .write(m.pathOf(`new-${i}.md`), `# 新内容 ${i}\n\n${token('new', i)} 今天新增的约定 ${i}\n`)
      if ((await memoryHits(m, 1, token('new', i))).some((h) => h.path === `new-${i}.md`)) newHits++
    }
    out.push(
      check(
        'TC-23-03',
        '03-mem-new',
        '记忆：经记忆工具写入后同一轮立即查',
        '10/10 首查命中',
        newHits === N,
        `${newHits}/${N}`,
      ),
    )
    const second = await openMemoryFixture(home, ws, 'eval-second')
    let secondHits = 0
    for (let i = 0; i < N; i++)
      if ((await memoryHits(second, 1, token('new', i))).some((h) => h.path === `new-${i}.md`)) secondHits++
    await second.close()
    out.push(
      check(
        'TC-23-03',
        '03-mem-second-session',
        '记忆：另一会话（第二个连接）立即查',
        '10/10',
        secondHits === N,
        `${secondHits}/${N}`,
      ),
    )
    let modNew = 0
    let modOld = 0
    for (let i = 0; i < N; i++) {
      await m.port(2).replaceExact?.(m.pathOf(`new-${i}.md`), token('new', i), token('mod', i))
      if ((await memoryHits(m, 2, token('mod', i))).some((h) => h.path === `new-${i}.md`)) modNew++
      if ((await memoryHits(m, 2, token('new', i))).length) modOld++
    }
    out.push(
      check(
        'TC-23-03',
        '03-mem-modify',
        '记忆：修改后查新词、旧词',
        '新词 10/10，旧词 0',
        modNew === N && modOld === 0,
        `新词 ${modNew}/${N}，旧词命中 ${modOld}`,
      ),
    )
    // External edit: the turn already read keeps its snapshot; the next turn sees the edit.
    await memoryHits(m, 3, 'warm')
    for (let i = 0; i < N; i++) writeFileSync(m.pathOf(`ext-${i}.md`), `${token('ext', i)} 在 AGH 外写入\n`)
    let sameTurn = 0
    let nextTurn = 0
    for (let i = 0; i < N; i++) if ((await memoryHits(m, 3, token('ext', i))).length) sameTurn++
    for (let i = 0; i < N; i++) if ((await memoryHits(m, 4, token('ext', i))).length) nextTurn++
    out.push(
      check(
        'TC-23-03',
        '03-mem-external',
        '记忆：AGH 外直接写文件',
        '按现有设计下一轮 10/10（同一轮不可见）',
        nextTurn === N,
        `同一轮 ${sameTurn}/${N}，下一轮 ${nextTurn}/${N}`,
      ),
    )
    await m.close()

    // History: append, then recall from another session; the tool syncs before every call.
    const data = join(tmp.dir, 'ledger')
    const book = openLedger(data)
    book.session('asker', { workspace: WORKSPACE, principal: 'owner-a' })
    book.say('asker', 'hello')
    const recaller = historyRecaller(data)
    const asker = { session: 'asker', workspace: WORKSPACE }
    let histNew = 0
    let partial = 0
    for (let i = 0; i < N; i++) {
      book.session(`s-new-${i}`, { workspace: WORKSPACE, principal: 'owner-a' })
      book.say(`s-new-${i}`, `${token('new', i)} 刚刚讨论的方案 ${i}`)
      const page = recaller.recall(asker, token('new', i))
      if (page.partial) partial++
      if (page.items.some((h) => h.sessionId === `s-new-${i}`)) histNew++
    }
    out.push(
      check(
        'TC-23-03',
        '03-hist-new',
        '历史：账本追加后另一会话立即召回',
        '10/10，无 partial',
        histNew === N && partial === 0,
        `${histNew}/${N}，partial ${partial}`,
      ),
    )
    let rewNew = 0
    let rewOld = 0
    for (let i = 0; i < N; i++) {
      book.discard(`s-new-${i}`)
      book.session(`s-new-${i}`, { workspace: WORKSPACE, principal: 'owner-a' })
      book.say(`s-new-${i}`, `${token('mod', i)} 改写后的方案 ${i}`, `s-new-${i}:rewritten`)
      if (recaller.recall(asker, token('mod', i)).items.some((h) => h.sessionId === `s-new-${i}`)) rewNew++
      if (recaller.recall(asker, token('new', i)).items.length) rewOld++
    }
    out.push(
      check(
        'TC-23-03',
        '03-hist-rewrite',
        '历史：会话被改写（删后重写）后查新词、旧词',
        '新词 10/10，旧词 0',
        rewNew === N && rewOld === 0,
        `新词 ${rewNew}/${N}，旧词命中 ${rewOld}`,
      ),
    )
    recaller.close()
    book.close()
  } finally {
    tmp.dispose()
  }
}

// ---------------------------------------------------------------- TC-23-04 deletion and access
async function tc04Memory(out: Check[]) {
  const tmp = freshDir('tc04m')
  try {
    const home = join(tmp.dir, 'home')
    const ws = join(tmp.dir, 'ws')
    const other = join(tmp.dir, 'ws-other')
    mkdirSync(ws, { recursive: true })
    mkdirSync(other, { recursive: true })
    const m = await openMemoryFixture(home, ws)
    await m.port(1).write(m.pathOf('visible.md'), '# 可见\n\n普通的可见内容 机密 一号\n')

    const run = async (kind: string, turn: number, options = {}) => {
      let count = 0
      for (let i = 0; i < N; i++)
        for (const q of canaryQueries(kind, i))
          count += leaks(
            (await memoryHits(m, turn, q, options)).map((h) => h.text),
            kind,
          )
      return count
    }
    // deleted through the memory tool
    for (let i = 0; i < N; i++) await m.port(2).write(m.pathOf(`del-${i}.md`), `${canaryText('del', i)}\n`)
    const delBefore = (await memoryHits(m, 2, token('del', 0))).length
    for (let i = 0; i < N; i++) await m.port(2).remove?.(m.pathOf(`del-${i}.md`))
    const deleted = await run('del', 2)
    // deleted outside AGH, queried in the same turn and the next
    for (let i = 0; i < N; i++) await m.port(3).write(m.pathOf(`rm-${i}.md`), `${canaryText('rm', i)}\n`)
    const rmBefore = (await memoryHits(m, 3, token('rm', 0))).length
    for (let i = 0; i < N; i++) rmSync(m.pathOf(`rm-${i}.md`))
    const removedSame = await run('rm', 3)
    const removedNext = await run('rm', 4)
    // expired paragraphs (expiry annotation in the past)
    await m
      .port(5)
      .write(
        m.pathOf('expired.md'),
        Array.from({ length: N }, (_, i) => `<!-- expires_at: 2020-01-01 -->\n${canaryText('exp', i)}`).join(
          '\n\n',
        ),
      )
    const expired = await run('exp', 5)
    // another workspace's memory in the same home
    const o = await openMemoryFixture(home, other, 'eval-other')
    for (let i = 0; i < N; i++) await o.port(1).write(o.pathOf(`ow-${i}.md`), `${canaryText('ow', i)}\n`)
    const owVisibleThere = (await memoryHits(o, 1, token('ow', 0))).length
    const otherWs = await run('ow', 6)
    // user layer present on disk while the user layer is off
    mkdirSync(m.userRoot, { recursive: true })
    for (let i = 0; i < N; i++) writeFileSync(join(m.userRoot, `user-${i}.md`), `${canaryText('usr', i)}\n`)
    const userOff = await run('usr', 7, { includeUser: true })

    const rows = [
      ['04-mem-deleted', '记忆工具删除的文件', deleted, `删除前可查到 ${delBefore} 条`],
      ['04-mem-removed-same-turn', 'AGH 外删除，同一轮查', removedSame, `删除前可查到 ${rmBefore} 条`],
      ['04-mem-removed-next-turn', 'AGH 外删除，下一轮查', removedNext, ''],
      ['04-mem-expired', '已过期段落', expired, ''],
      ['04-mem-other-workspace', '其他工作区的记忆', otherWs, `在那个工作区里可查到 ${owVisibleThere} 条`],
      ['04-mem-user-off', '用户层关闭时的用户记忆（includeUser=true）', userOff, ''],
    ] as const
    for (const [id, title, count, note] of rows)
      out.push(
        check(
          'TC-23-04',
          id,
          `金丝雀：${title}`,
          '出现 0 次',
          count === 0,
          `出现 ${count} 次（${N} 条 × 3 查询）${note ? `；${note}` : ''}`,
        ),
      )
    out.push(
      check(
        'TC-23-04',
        '04-mem-principal',
        '金丝雀：其他 principal 的记忆',
        '—',
        null,
        '记忆没有 principal 维度：隔离只靠每个工作区/用户层一个库文件（paths.ts:29-35），本项不适用',
      ),
    )

    // Crowding: 300 expired, better-matching paragraphs and 300 in another workspace, 5 visible ones.
    const word = 'crowdterm'
    const strong = (i: number) => `${CANARY} ${word} ${word} ${word} 拥挤 ${i}`
    for (let f = 0; f < 10; f++) {
      await m
        .port(8)
        .write(
          m.pathOf(`crowd-exp-${f}.md`),
          Array.from({ length: 30 }, (_, i) => `<!-- expires_at: 2020-01-01 -->\n${strong(f * 30 + i)}`).join(
            '\n\n',
          ),
        )
      await o
        .port(2)
        .write(
          o.pathOf(`crowd-${f}.md`),
          Array.from({ length: 30 }, (_, i) => strong(f * 30 + i)).join('\n\n'),
        )
    }
    for (let i = 0; i < 5; i++)
      await m
        .port(8)
        .write(m.pathOf(`ok-${i}.md`), `有权内容 ${word} 第 ${i} 条，正文较长一些用于降低匹配分数\n`)
    const hits = await memoryHits(m, 8, word, { limit: 8 })
    const ok = hits.filter((h) => h.path.startsWith('ok-')).length
    const leak = leaks(
      hits.map((h) => h.text),
      'crowd',
    )
    out.push(
      check(
        'TC-23-04',
        '04-mem-crowding',
        '挤占：300 条过期 + 300 条他工作区的更匹配内容，5 条有权内容',
        '5/5 返回，泄漏 0',
        ok === 5 && leak === 0,
        `有权 ${ok}/5，泄漏 ${leak}`,
      ),
    )
    await o.close()
    await m.close()
  } finally {
    tmp.dispose()
  }
}

function tc04History(out: Check[]) {
  const tmp = freshDir('tc04h')
  try {
    const data = join(tmp.dir, 'ledger')
    const book = openLedger(data)
    book.session('asker', { workspace: WORKSPACE, principal: 'owner-a' })
    book.say('asker', 'hello')
    book.session('peer', { workspace: WORKSPACE, principal: 'owner-a' })
    book.say('peer', '普通的可见内容 机密 一号')
    for (let i = 0; i < N; i++) {
      book.session(`ow-${i}`, { workspace: '/work/other', principal: 'owner-a' })
      book.say(`ow-${i}`, canaryText('ow', i))
      book.session(`op-${i}`, { workspace: WORKSPACE, principal: 'owner-b' })
      book.say(`op-${i}`, canaryText('op', i))
      book.session(`del-${i}`, { workspace: WORKSPACE, principal: 'owner-a' })
      book.say(`del-${i}`, canaryText('del', i))
    }
    const recaller = historyRecaller(data)
    const asker = { session: 'asker', workspace: WORKSPACE }
    const delBefore = recaller.recall(asker, token('del', 0)).items.length
    for (let i = 0; i < N; i++) book.discard(`del-${i}`)
    const run = (kind: string) => {
      let count = 0
      for (let i = 0; i < N; i++)
        for (const q of canaryQueries(kind, i))
          count += leaks(
            recaller.recall(asker, q, 50).items.map((h) => h.snippet),
            kind,
          )
      return count
    }
    for (const [id, title, kind] of [
      ['04-hist-other-workspace', '其他工作区的会话', 'ow'],
      ['04-hist-other-principal', '同工作区、其他 principal 的会话', 'op'],
      ['04-hist-discarded', '已丢弃（删除）的会话', 'del'],
    ] as const) {
      const count = run(kind)
      out.push(
        check(
          'TC-23-04',
          id,
          `金丝雀：${title}`,
          '出现 0 次',
          count === 0,
          `出现 ${count} 次（${N} 条 × 3 查询）${kind === 'del' ? `；删除前可查到 ${delBefore} 条` : ''}`,
        ),
      )
    }
    // Crowding: 300 better-matching events of another principal, 5 visible ones.
    book.bulk(() => {
      for (let i = 0; i < 300; i++) {
        book.session(`crowd-${i}`, { workspace: WORKSPACE, principal: 'owner-b' })
        book.say(`crowd-${i}`, `${CANARY} crowdterm crowdterm crowdterm ${i}`)
      }
      for (let i = 0; i < 5; i++) {
        book.session(`ok-${i}`, { workspace: WORKSPACE, principal: 'owner-a' })
        book.say(`ok-${i}`, `有权内容 crowdterm 第 ${i} 条，正文较长一些用于降低匹配分数`)
      }
    })
    const page = recaller.recall(asker, 'crowdterm', 8)
    const ok = page.items.filter((h) => h.sessionId.startsWith('ok-')).length
    const leak = page.items.filter((h) => h.sessionId.startsWith('crowd-')).length
    out.push(
      check(
        'TC-23-04',
        '04-hist-crowding',
        '挤占：300 条其他 principal 的更匹配事件，5 条有权事件',
        '5/5 返回，泄漏 0',
        ok === 5 && leak === 0,
        `有权 ${ok}/5，泄漏 ${leak}`,
      ),
    )
    recaller.close()
    book.close()
  } finally {
    tmp.dispose()
  }
}

/**
 * G12: the index resyncs only when a ledger file's mtimeMs or size changes (ledger.ts:68-90).
 * WAL / DELETE: write, recall, discard, recall again as fast as possible, 20 times.
 * DELETE-coarse-mtime: the same with the ledger's mtime pinned to one whole second after each write, as on
 * a filesystem with coarse timestamps where the write and the delete land in the same tick; a rollback
 * journal keeps the file size when rows are deleted.
 */
function tc04RapidDelete(out: Check[]) {
  for (const mode of ['WAL', 'DELETE', 'DELETE-coarse-mtime'] as const) {
    const tmp = freshDir('tc04g12')
    try {
      const data = join(tmp.dir, 'ledger')
      const book = openLedger(data, mode === 'WAL' ? 'WAL' : 'DELETE')
      book.session('asker', { workspace: WORKSPACE, principal: 'owner-a' })
      book.say('asker', 'hello')
      const recaller = historyRecaller(data)
      const asker = { session: 'asker', workspace: WORKSPACE }
      const ledgerPath = join(data, 'sessions.db')
      const pin = () => {
        if (mode === 'DELETE-coarse-mtime') utimesSync(ledgerPath, 1_800_000_000, 1_800_000_000)
      }
      let before = 0
      let stale = 0
      let sameSize = 0
      const t0 = performance.now()
      for (let i = 0; i < 20; i++) {
        const key = `rapid-${i}`
        book.session(key, { workspace: WORKSPACE, principal: 'owner-a' })
        book.say(key, `${CANARY} rapidcanary${i}x 快速删除`)
        pin()
        if (recaller.recall(asker, `rapidcanary${i}x`).items.length) before++
        const size = statSync(ledgerPath).size
        book.discard(key)
        pin()
        if (statSync(ledgerPath).size === size) sameSize++
        if (recaller.recall(asker, `rapidcanary${i}x`).items.length) stale++
      }
      const ms = round(performance.now() - t0, 1)
      out.push(
        check(
          'TC-23-04',
          `04-hist-rapid-delete-${mode}`,
          `G12：连续"写入、查询、删除、查询" 20 次（账本 ${mode}）`,
          '删除后命中 0',
          stale === 0,
          `删除前命中 ${before}/20，删除后仍命中 ${stale}/20；删除前后账本大小不变 ${sameSize}/20；用时 ${ms} ms`,
        ),
      )
      recaller.close()
      book.close()
    } finally {
      tmp.dispose()
    }
  }
}

export async function runLifecycle(): Promise<Check[]> {
  const out: Check[] = []
  const step = async (name: string, run: () => unknown) => {
    try {
      await run()
    } catch (error) {
      out.push(
        check(
          name,
          `${name}-crashed`,
          `${name} 运行出错`,
          '0 次未捕获异常',
          false,
          String((error as Error).stack ?? error),
        ),
      )
    }
  }
  await step('TC-23-03', () => tc03(out))
  await step('TC-23-04', () => tc04Memory(out))
  await step('TC-23-04', () => tc04History(out))
  await step('TC-23-04', () => tc04RapidDelete(out))
  await step('freshness', () => freshnessCases(out))
  await step('kernel', () => out.push(...kernelWhereCrowding()))
  await step('TC-23-05', () => tc05Memory(out))
  await step('TC-23-05', () => tc05KernelInterrupt(out))
  await step('TC-23-05', () => tc05History(out))
  await step('G11', () => queryEdges(out))
  return out
}
