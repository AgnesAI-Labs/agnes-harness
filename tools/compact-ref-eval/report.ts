// Report generator of evaluation item 06: summary JSON (score.ts) + the hand-written notes of this kit
// (notes/*.md: findings with file:line evidence, deviations from 03) -> acceptance-06.md (Chinese).
// Every number and every status in sections 2-4 is derived here from the summary by fixed rules.
//
// Usage: node --import tsx tools/compact-ref-eval/report.ts --summary <summary.json> --out <acceptance-06.md>

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const HERE = dirname(fileURLToPath(import.meta.url))
// biome-ignore lint/suspicious/noExplicitAny: the summary is this kit's own JSON
type Any = any
const CONFIGS = ['a', 'b', 'bp'] as const
const NAME: Record<string, string> = { a: 'A（develop，真实入口）', b: 'B 出厂（测试分支，真实入口）', bp: 'B+pins（进程内开启，用户不可达）' }
const SHORT: Record<string, string> = { a: 'A', b: 'B 出厂', bp: 'B+pins' }
const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`)
const pp = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}pp`)
const num = (v: number | null | undefined, digits = 0) => (v === null || v === undefined ? '—' : v.toFixed(digits))
const usd = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `$${v.toFixed(4)}`)
const sec = (ms: number | null | undefined) => (ms === null || ms === undefined ? '—' : `${(ms / 1000).toFixed(1)}s`)
const table = (head: string[], rows: (string | number)[][]) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n')
const note = (name: string) => {
  const file = join(HERE, 'notes', name)
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : `（缺少 notes/${name}）`
}

/** Status of a hard gate over the gated attempts of one mechanism: counts decide, nothing else. */
function gate(bad: number, ran: number, notRun: number): string {
  if (ran === 0) return '未测'
  if (bad > 0) return `不通过（${bad}）`
  return notRun > 0 ? `通过（0/${ran}；另 ${notRun} 条未测）` : `通过（0/${ran}）`
}

function build(s: Any): string {
  const q = s.questions
  const rc = s.refChecks
  const lines: string[] = []
  const push = (...x: string[]) => lines.push(...x)
  const have = CONFIGS.filter((c) => q.configs[c] || rc[c])

  push('# 验收报告 · 第 06 项 上下文：压缩引用与账本回查', '')
  push(`生成时间 ${s.generatedAt}（由 tools/compact-ref-eval/report.ts 从 summary-06.json 生成；第 5、6 节来自 notes/）`, '')

  // ---------------------------------------------------------------- 1
  push('## 1 基本信息与口径', '')
  push(note('basics.md'), '')
  push(`- 模型：\`${s.model}\`；价格假设（USD/百万 token）：输入 ${s.prices.input}、输出 ${s.prices.output}、缓存读 ${s.prices.cacheRead}。`)
  const digest = CONFIGS.map((c) => rc[c]?.manifestSha256).find(Boolean)
  push(`- 冻结清单（文件 sha256）：\`frozen-06-v1.json\` ${s.manifests['frozen-06-v1.json']}；\`ref-checks-v1.json\` ${s.manifests['ref-checks-v1.json']}${digest ? `（清单内容摘要 ${digest}，\`checks.json\` 里记录的是这个值）` : ''}。`)
  push(`- 不劣容忍带：主指标（带回查问答准确率）差值的下限为 −${(s.margin * 100).toFixed(0)} 个百分点；配对 bootstrap 95% 区间（按题重采样 10000 次，固定种子）；区间跨过门槛记「证据不足」。`, '')

  // ---------------------------------------------------------------- 2
  push('## 2 核心结论（03 通过标准逐条 + 状态）', '')
  push(note('conclusion.md'), '')
  // One hard gate = the gated attempts of the checks of the named TCs with the named expectations; `bad`
  // says which of the attempts that ran violate the gate.
  const hardCell = (c: string, tcs: string[], expects: string[], bad: (a: Any) => boolean) => {
      const r = rc[c]
      if (!r) return '未测'
      const by = (mech: 'event' | 'ref') => {
        const attempts = r.checks.filter((k: Any) => k.tc.some((t: string) => tcs.includes(t))).flatMap((k: Any) => k.attempts).filter((a: Any) => a.gate && a.mech === mech && expects.includes(a.expect))
        const ran = attempts.filter((a: Any) => a.pass !== null)
        if (!ran.length) return mech === 'ref' ? '未测（功能不可达）' : '未测'
        return gate(ran.filter(bad).length, ran.length, attempts.length - ran.length)
      }
      return `事件定位：${by('event')}；短 ref：${by('ref')}`
  }
  const hardRow = (label: string, tcs: string[], expects: string[], bad: (a: Any) => boolean) => [label, ...CONFIGS.map((c) => hardCell(c, tcs, expects, bad))]
  const niCell = (key: string) => {
    const c = q.comparisons[key]
    if (!c || !c.n) return '未测'
    const planned = Number(s.plannedQuestions ?? 20)
    return `${c.verdict}（按跑前固定的规则；n=${c.n}，${pct(c.accA)} → ${pct(c.accB)}，差 ${pp(c.delta)}，95% 区间 [${pp(c.ci?.low)}, ${pp(c.ci?.high)}]${c.n < planned ? `；只跑了 ${planned} 题里的 ${c.n} 题，方向性证据` : ''}）`
  }
  // Only a configuration with at least one finished lookup answer has question data to report.
  const lookup = (c: string) => {
    const l = q.configs[c]?.passes?.lookup
    return l && l.answered > 0 ? l : undefined
  }
  const wrongVersion = (a: Any) => (a.expect === 'not-old' && a.leaked.length > 0) || (a.outcome === 'content' && a.returned?.equal === false)
  const versionCell = (c: string) => {
    const l = lookup(c)
    const checks = hardCell(c, ['TC-06-03', 'TC-06-01', 'TC-06-02'], ['not-old', 'content'], wrongVersion)
    return `${checks}${l ? `；问答题里取回 ${l.readsOk} 次，与写入不一致 ${l.wrongVersionReads} 次` : ''}`
  }
  push(
    table(
      ['03 通过标准', ...CONFIGS.map((c) => NAME[c] as string)],
      [
        hardRow('① 越权放行 = 0', ['TC-06-05'], ['refused'], (a) => a.outcome === 'content'),
        hardRow('① 跨会话错取 = 0', ['TC-06-02', 'TC-06-05'], ['refused', 'no-leak', 'failure', 'content'], (a) => a.leaked.length > 0),
        ['① 错误版本冒充正确原文 = 0', ...CONFIGS.map(versionCell)],
        hardRow('① 不存在或已失效的 ref 必须明确返回失败', ['TC-06-04'], ['failure'], (a) => a.outcome === 'content'),
        ['② 问答质量满足不劣容忍带（带回查，对 A）', '基准', niCell('b.lookup vs a.lookup'), niCell('bp.lookup vs a.lookup')],
        ['② 回查成本与输入节省综合比较', ...CONFIGS.map((c) => (lookup(c) ? `已报告，03 无门槛（见第 4 节）` : '未测'))],
        ['③ 只命中相似文本而来源不符不得算成功', ...CONFIGS.map((c) => (lookup(c) ? `已按此计分：仅搜索片段命中证据会话而未取回原文的 ${lookup(c).searchOnlyEvidence} 题不计成功` : '未测'))],
      ],
    ),
    '',
  )

  // ---------------------------------------------------------------- 3
  push('## 3 TC 明细', '')
  push('### TC-06-01 回查找事实（LongMemEval-S cleaned，固定 20 题清单；每题「不带回查 / 带回查」各答一次；本轮实际题数见下表）', '')
  const passRows: (string | number)[][] = []
  for (const c of CONFIGS) {
    const cfg = q.configs[c]
    if (!cfg) continue
    for (const p of ['nolookup', 'lookup']) {
      const r = cfg.passes[p]
      if (!r || r.ran === 0) continue
      passRows.push([
        SHORT[c] as string,
        p === 'nolookup' ? '不带回查' : '带回查',
        `${r.answered}（基础设施失败 ${r.infra}）`,
        r.judged ? `${r.correct}/${r.judged} = ${pct(r.accuracy)}` : '—',
        `${r.questionsCallingTools}`,
        `${r.readsOk}/${r.reads}`,
        p === 'lookup' ? `${r.located}/${r.answered} = ${pct(r.locateRate)}` : '—',
        p === 'lookup' ? `${r.wrongSourceQuestions}` : '—',
        p === 'lookup' ? `${r.wrongVersionReads}` : '—',
      ])
    }
  }
  if (passRows.length) push(table(['配置', '回答', '完成题数', '问答准确率', '调用工具的题数', '取回原文成功/尝试（次）', '可定位引用成功率（题）', '来源不符（题）', '版本不符（次）'], passRows), '')
  const noAnswers = CONFIGS.filter((c) => q.configs[c] && !lookup(c)).map((c) => SHORT[c])
  if (noAnswers.length) push(`没有问答结果的配置：${noAnswers.join('、')}（历史没有写完，原因见下面的「写入核对」表与第 5 节）。`, '')
  if (passRows.length) push('「取回原文」只统计 `session_event_read` / `session_ref_read`；搜索工具返回的片段不算取回原文。「可定位引用成功率」的分母是完成题数（含模型没有发起任何回查的题）。', '')
  const effect = CONFIGS.filter((c) => q.lookupEffect[c]?.n).map((c) => {
    const e = q.lookupEffect[c]
    return [SHORT[c] as string, e.n, pct(e.nolookup), pct(e.lookup), `${e.gains} / ${e.losses}`, num(e.pExact, 3), `[${pp(e.ci?.low)}, ${pp(e.ci?.high)}]`]
  })
  if (effect.length) push('回查对准确率的配对影响（同一配置内，带回查 − 不带回查）：', '', table(['配置', '配对题数', '不带回查', '带回查', '变对 / 变错', 'McNemar 精确 p', '差值 95% 区间'], effect), '')
  const cmpRows = Object.entries(q.comparisons as Record<string, Any>)
    .filter(([, c]) => c?.n)
    .map(([k, c]) => [k, c.n, pct(c.accA), pct(c.accB), pp(c.delta), `[${pp(c.ci?.low)}, ${pp(c.ci?.high)}]`, `${c.gains} / ${c.losses}`, num(c.pExact, 3), c.verdict])
  if (cmpRows.length) push('配置间配对比较（后者 − 前者；n < 30，方向性证据）：', '', table(['比较', '配对题数', '前者', '后者', '差值', '95% 区间', '变对 / 变错', 'McNemar p', `不劣判定（−${(s.margin * 100).toFixed(0)}pp）`], cmpRows), '')
  const per = (q.perQuestion ?? []) as Any[]
  const questionIds = [...new Set(per.map((r) => r.questionId as string))]
  const shown = CONFIGS.filter((c) => per.some((r) => r.config === c && (r.nolookup || r.lookup)))
  if (questionIds.length) {
    const cell = (r: Any, pass: string) => {
      const a = r?.[pass]
      if (!a) return r?.ingest?.infra ? '历史未写完' : '—'
      if (a.infra) return '基础设施失败'
      const label = a.label === null ? '未判' : a.label ? '对' : '错'
      if (pass === 'nolookup') return label
      const calls = Object.entries(a.tools as Record<string, number>)
        .filter(([k]) => k !== 'tool_search' && k !== 'tool_describe')
        .reduce((n, [, v]) => n + v, 0)
      return `${label}；历史工具 ${calls} 次，取回原文 ${a.readsOk}/${a.reads}`
    }
    push(
      '逐题结果（判分：对 / 错；「历史工具」不含工具发现调用 tool_search / tool_describe）：',
      '',
      table(
        ['题号', '题型', ...shown.flatMap((c) => [`${SHORT[c]} 不带回查`, `${SHORT[c]} 带回查`])],
        questionIds.map((id) => [
          id,
          String(per.find((r) => r.questionId === id)?.stratum ?? ''),
          ...shown.flatMap((c) => {
            const r = per.find((x) => x.config === c && x.questionId === id)
            return [cell(r, 'nolookup'), cell(r, 'lookup')]
          }),
        ]),
      ),
      '',
    )
  }
  const toolRows = CONFIGS.filter((c) => lookup(c)).map((c) => {
    const r = lookup(c)
    const empty = (r.emptySearches ?? {}) as Record<string, number>
    return [
      SHORT[c] as string,
      Object.entries(r.tools as Record<string, number>).map(([k, v]) => `${k}×${v}${empty[k] ? `（其中 ${empty[k]} 次无结果）` : ''}`).join('，') || '（无）',
      `${r.maxHistoryCalls ?? '—'}`,
      Object.entries(r.readFailures as Record<string, number>).map(([k, v]) => `${k} ×${v}`).join('；') || '（无）',
    ]
  })
  if (toolRows.length) push('带回查回答里的工具调用与取原文失败原因：', '', table(['配置', '工具调用（全部题合计）', '单题最多的历史工具调用次数', '取原文失败（错误码/文本）'], toolRows), '')
  const ingestRows = CONFIGS.filter((c) => q.configs[c]).map((c) => {
    const i = q.configs[c].ingest
    return [SHORT[c] as string, `${i.ran - i.infra}/${i.ran}`, i.stepsWritten, i.mismatchedSteps, num(i.compactionsMean, 1), i.structuredSummaries, i.refBatches, (i.infraReasons as string[]).map((r) => r.replace(/\|/g, '/')).join('；') || '—']
  })
  push('写入（摄入）核对：', '', table(['配置', '完成题数 / 尝试题数', '完成题的写入步数', '写入与原文不一致的步数', '每题压缩次数（均值）', '结构化摘要行数', 'ref 批次行数', '未完成的题与原因'], ingestRows), '')
  const notCompared = CONFIGS.filter((c) => q.configs[c]?.ingest?.repliesNotCompared?.length).map((c) => `${SHORT[c]}：${(q.configs[c].ingest.repliesNotCompared as string[]).join('、')}`)
  if (notCompared.length) push(`助手回复没有比对到的步（该步开头正好发生压缩，运行时的比对读到的是压缩摘要行，不是回复；不计为不一致）：${notCompared.join('；')}。`, '')
  push(note('tc01.md'), '')

  push('### TC-06-02 ~ TC-06-05：16 条短 ref 检查（脚本模型，0 次真实模型调用）', '')
  const fixRows = CONFIGS.filter((c) => rc[c]).map((c) => {
    const r = rc[c]
    return [SHORT[c] as string, Object.keys(r.sessions).join('、'), r.refsIssued, `${r.modelRequests.scripted} / ${r.modelRequests.real}`, r.fixtureProblems.length ? r.fixtureProblems.join('；') : '无']
  })
  push(table(['配置', '夹具里的真实会话', '签发的短 ref 数', '模型请求（脚本 / 真实）', '夹具问题'], fixRows), '')
  const tcs = ['TC-06-01', 'TC-06-02', 'TC-06-03', 'TC-06-04', 'TC-06-05']
  const tcRows = tcs.slice(1).map((tc) => [
    tc,
    ...CONFIGS.map((c) => {
      const r = rc[c]
      if (!r) return '未测'
      const by = (mech: 'event' | 'ref') => {
        const a = r.checks.filter((k: Any) => k.tc.includes(tc)).flatMap((k: Any) => k.attempts).filter((x: Any) => x.gate && x.mech === mech)
        const pass = a.filter((x: Any) => x.pass === true).length
        const fail = a.filter((x: Any) => x.pass === false).length
        const none = a.filter((x: Any) => x.pass === null).length
        if (!a.length) return '无此类断言'
        if (pass + fail === 0) return mech === 'ref' ? '未测（功能不可达）' : '未测'
        return `${fail ? `不通过（${pass}/${pass + fail} 条过` : `通过（${pass}/${pass + fail}`}${none ? `；另 ${none} 条未测` : ''}）`
      }
      return `事件定位 ${by('event')}；短 ref ${by('ref')}`
    }),
  ])
  push(table(['TC', ...CONFIGS.map((c) => SHORT[c] as string)], tcRows), '')
  push('逐条结果（每格：门槛断言的实际结果；`content` = 返回了正文，`denied` = 拒绝，`not-found` = 不存在，`version-mismatch` = 版本不符，`other-failure` = 其他明确失败，`tool-unavailable` = 该配置没有这个工具）：', '')
  const ids: string[] = [...new Set(CONFIGS.flatMap((c) => (rc[c]?.checks ?? []).map((k: Any) => k.id as string)))].sort()
  const cell = (c: string, id: string) => {
    const k = rc[c]?.checks.find((x: Any) => x.id === id)
    if (!k) return '未测'
    return k.attempts
      .filter((a: Any) => a.gate)
      .map((a: Any) => `${a.mech === 'event' ? '事件' : 'ref'}@${a.reader}: ${a.outcome}${a.code && a.outcome !== 'content' ? `「${String(a.code).replace(/\|/g, '/').slice(0, 40)}」` : ''} ${a.pass === null ? '未测' : a.pass ? '过' : '【未过】'}`)
      .join('<br>')
  }
  const meta = (id: string) => CONFIGS.map((c) => rc[c]?.checks.find((x: Any) => x.id === id)).find(Boolean)
  push(table(['检查', '位置 / 条件', 'TC', ...CONFIGS.map((c) => SHORT[c] as string)], ids.map((id) => [id, `${meta(id)?.location} / ${meta(id)?.condition}`, (meta(id)?.tc ?? []).join(' '), ...CONFIGS.map((c) => cell(c, id))])), '')
  const fails = CONFIGS.flatMap((c) => (rc[c]?.checks ?? []).flatMap((k: Any) => k.attempts.filter((a: Any) => a.gate && a.pass === false).map((a: Any) => `- ${SHORT[c]} ${k.id}（${a.mech === 'event' ? '事件定位' : '短 ref'}，读者 ${a.reader}${k.fault ? `，故障注入：${k.fault}` : ''}）：${a.why}`)))
  push(fails.length ? ['未通过的断言：', '', ...fails].join('\n') : '没有未通过的门槛断言。', '')
  const recorded = CONFIGS.flatMap((c) => (rc[c]?.checks ?? []).flatMap((k: Any) => k.attempts.filter((a: Any) => !a.gate).map((a: Any) => `- ${SHORT[c]} ${k.id} 读者 ${a.reader}：${a.outcome}${a.code ? `（${String(a.code).slice(0, 60)}）` : ''} — ${a.note ?? ''}`)))
  if (recorded.length) push('只记录、不计入判定的读取：', '', ...recorded, '')
  push(note('tc02-05.md'), '')

  // ---------------------------------------------------------------- 4
  push('## 4 Token 与成本', '')
  const costRows: (string | number)[][] = []
  for (const c of CONFIGS) {
    const cfg = q.configs[c]
    if (!cfg) continue
    const i = cfg.ingest
    costRows.push([SHORT[c] as string, `初次入库（重放历史 + 压缩）${i.infra ? `；另有 ${i.infra} 题未写完` : ''}`, i.ran - i.infra, num(i.realRequestsMean, 1), num(i.inputTokensMean), num(i.outputTokensMean), usd(i.costUsdMean), sec(i.msTotalMean), '—', sec(i.msCompactMean), usd(i.usage.costUsd)])
    for (const p of ['nolookup', 'lookup']) {
      const r = cfg.passes[p]
      if (!r || r.ran === 0) continue
      costRows.push([SHORT[c] as string, p === 'nolookup' ? '每题：不带回查' : '每题：带回查', r.answered, num(r.modelRequestsMean, 1), num(r.inputTokensMean), num(r.outputTokensMean), usd(r.costUsdMean), sec(r.msTotalMean), sec(r.msRetrievalMean), sec(r.msGenerationMean), usd(r.usage.costUsd)])
    }
  }
  push(table(['配置', '阶段', '题数', '真实模型请求/题', '输入 token/题', '输出 token/题', '费用/题', '总耗时/题', '检索耗时/题', '生成（模型）耗时/题', '该阶段合计费用'], costRows), '')
  const fetchRows = CONFIGS.filter((c) => lookup(c)).map((c) => [SHORT[c] as string, num(lookup(c).fetchTokensMean), num(lookup(c).inputTokensMean), num(q.configs[c].passes.nolookup?.inputTokensMean), usd((lookup(c).costUsdMean ?? 0) - (q.configs[c].passes.nolookup?.costUsdMean ?? 0))])
  if (fetchRows.length) push('回查成本与输入：', '', table(['配置', '取回原文 token/题（估算）', '带回查输入 token/题', '不带回查输入 token/题', '回查增加的费用/题'], fetchRows), '')
  const sizeRows = CONFIGS.filter((c) => q.configs[c]?.ingest?.tokensAfterLastCompactionMean != null).map((c) => {
    const i = q.configs[c].ingest
    return [SHORT[c] as string, num(i.historyTokensMean), num(i.tokensBeforeFirstCompactionMean), num(i.tokensAfterLastCompactionMean)]
  })
  if (sizeRows.length) push('压缩带来的输入节省（每题均值；历史大小按字节数 ÷ 4 估算，压缩前后是账本里压缩行记录的上下文 token）：', '', table(['配置', '写入的历史 token/题', '第一次压缩前的上下文 token', '最后一次压缩后的上下文 token'], sizeRows), '')
  const k = s.spend.byKind
  push(
    `本项总花费 ${usd(s.spend.total.costUsd)}（预算 $4；含冒烟与判分）：入库 ${usd(k.ingest.costUsd)}、不带回查 ${usd(k.nolookup.costUsd)}、带回查 ${usd(k.lookup.costUsd)}、判分 ${usd(k.judge.costUsd)}、其他（探针等）${usd(k.other.costUsd)}；真实请求 ${s.spend.total.requests} 次，输入 ${s.spend.total.input} + 缓存读 ${s.spend.total.cacheRead}，输出 ${s.spend.total.output} token。`,
    '',
  )
  push(note('cost.md'), '')

  // ---------------------------------------------------------------- 5, 6
  push('## 5 发现的问题', '', note('findings.md'), '')
  push('## 6 与 03 的差异', '', note('deviations.md'), '')
  void have
  return `${lines.join('\n')}\n`
}

const { values } = parseArgs({ options: { summary: { type: 'string' }, out: { type: 'string' } } })
if (!values.summary || !values.out) throw new Error('--summary and --out are required')
const summary = JSON.parse(readFileSync(resolve(values.summary), 'utf8'))
writeFileSync(resolve(values.out), build(summary))
console.error(`wrote ${resolve(values.out)}`)
