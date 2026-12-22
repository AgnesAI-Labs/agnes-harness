import type { UINode, UISpan, UITurn } from '@agnes/protocol'
import { useContext, useRef } from 'react'
import { useDocumentLanguage } from '../../document-language.js'
import type { Translate } from '../../locales/index.js'
import { Disclosure } from '../../ui/disclosure.js'
import { Tag } from '../../ui/tag.js'
import { sameValue } from '../stable-records.js'
import type { ToolNode } from './context.js'
import { SubtaskDetailsButton, Subtasks, type SubtaskView } from './subtask-details.js'

export type DelegationStatus = NonNullable<ToolNode['delegatedTask']>['status']

function joinTraces(views: Map<string, SubtaskView>, traces: readonly UISpan[]) {
  // A match hides only its own key below it, not other delegated children.
  const active = new Set<SubtaskView>()
  const visit = (span: UISpan): void => {
    const key = span.childSessionKey
    const view = key === undefined ? undefined : views.get(key)
    const match = view && !active.has(view) ? view : undefined
    if (match) {
      active.add(match)
      match.trace = span.children
    }
    for (const child of span.children) {
      if (match && child.kind === 'turn') match.status = child.status === 'waiting' ? 'running' : child.status
      visit(child)
    }
    if (match) active.delete(match)
  }
  for (const trace of traces) visit(trace)
}

function delegationViews(nodes: readonly UINode[], traces: readonly UISpan[]) {
  const views = new Map<string, SubtaskView>()
  const notices = new Map<string, { status: DelegationStatus; task: string; data: unknown }>()
  for (const node of nodes) {
    if (node.kind === 'tool' && node.delegatedTask) {
      const task = node.delegatedTask
      views.set(task.childKey, {
        status: task.status,
        trace: [],
        task: task.task,
        role: node.delegatedRole,
        technical: [node.resultPreview, node.argsPreview].filter(Boolean).join('\n\n'),
      })
    } else if (node.kind === 'user' && node.system?.presentation?.kind === 'child-completed') {
      const data = node.system.data
      if (data && typeof data === 'object' && !Array.isArray(data) && typeof data.childKey === 'string') {
        const { status, label } = node.system.presentation
        notices.set(data.childKey, { status, task: label, data })
      }
    }
  }
  for (const [key, notice] of notices) {
    const view = views.get(key)
    if (view) view.status = notice.status
  }
  joinTraces(views, traces)
  for (const [key, notice] of notices) {
    if (views.get(key)?.role) continue
    views.set(key, {
      status: notice.status,
      trace: [],
      task: notice.task,
      role: undefined,
      technical: JSON.stringify(notice.data, null, 2),
    })
  }
  return views
}

export function useDelegationViews(nodes: readonly UINode[], turns: readonly UITurn[]) {
  const previous = useRef<{
    records: UINode[]
    traces: UISpan[]
    views: Map<string, SubtaskView>
  }>({ records: [], traces: [], views: new Map() })
  const records = nodes.filter(
    (node) =>
      (node.kind === 'tool' && node.delegatedTask) ||
      (node.kind === 'user' && node.system?.presentation?.kind === 'child-completed'),
  )
  const traces: UISpan[] = []
  if (records.some((node) => node.kind === 'tool'))
    for (const turn of turns) if (turn.trace) traces.push(turn.trace)
  const before = previous.current
  if (
    records.length === before.records.length &&
    records.every((node, i) => node === before.records[i]) &&
    traces.length === before.traces.length &&
    traces.every((trace, i) => sameValue(trace, before.traces[i]))
  ) {
    before.traces = traces
    return before.views
  }

  const views = delegationViews(records, traces)
  const keys = before.views.keys()
  // Parent and child views share trace subtrees; reuse exact comparisons only within this join.
  const pairs = new WeakMap()
  let unchanged = views.size === before.views.size
  for (const [key, view] of views) {
    const old = before.views.get(key)
    if (old && sameValue(old, view, pairs)) views.set(key, old)
    else unchanged = false
    if (unchanged && keys.next().value !== key) unchanged = false
  }
  previous.current = { records, traces, views: unchanged ? before.views : views }
  return previous.current.views
}

export function DelegationCard({
  node,
  status: initialStatus,
  t,
}: {
  node: ToolNode
  status: DelegationStatus
  t: Translate
}) {
  const view = useContext(Subtasks).get(node.delegatedTask?.childKey ?? '')
  const status = view?.status ?? initialStatus
  const language = useDocumentLanguage()
  const role = node.delegatedRole
  const task = node.delegatedTask
  if (!role || !task) return null
  const title = role.title[language === 'zh-CN' ? 'zh-CN' : 'en'] ?? role.title.en
  const summary = (task.task.trim().split('\n', 1)[0] ?? '').slice(0, 160)
  return (
    <section className="delegation-card" data-testid="delegation-card" data-status={status}>
      <div className="delegation-card-heading">
        <strong data-testid="delegated-role-attribution">{t('timeline.handledBy', { role: title })}</strong>
        <Tag tone={status === 'completed' || status === 'running' ? 'info' : 'bad'}>
          {t(`delegation.status.${status}`)}
        </Tag>
      </div>
      <p>{summary}</p>
      <SubtaskDetailsButton childKey={task.childKey} t={t} />
      <Disclosure variant="plain" summary={t('delegation.technical')}>
        <p>{task.childKey}</p>
        <p>{t('delegation.followUp')}</p>
        <pre>{node.resultPreview}</pre>
        {node.argsPreview && <pre>{node.argsPreview}</pre>}
      </Disclosure>
    </section>
  )
}
