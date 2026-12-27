/** @vitest-environment happy-dom */

import type { UINode, UISpan, UITurn } from '@agnes/protocol'
import {
  ConversationMessages,
  type ConversationMessagesProps,
  type ConversationProjectionStore,
  ConversationToolCard,
  conversationNodes,
  createConversationProjectionStore,
  useConversationProjection,
} from '@agnes/web-ui/conversation'
import { act, createElement, type ReactNode, useContext, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Subtasks, type SubtaskView } from '../src/conversation/messages/subtask-details.js'
import { zhT } from './locale.js'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.getSelection()?.removeAllRanges()
  host.remove()
})

function Probe({ store }: { store: ConversationProjectionStore }) {
  const projection = useConversationProjection(store)
  return createElement(ConversationMessages, {
    t: zhT,
    nodes: projection.nodes,
    ...(projection.turns ? { turns: projection.turns } : {}),
  })
}

const usage: UITurn['usage'] = {
  totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
  reasoningComplete: true,
  billingComplete: true,
  calls: [],
}

function turn(
  nodeIds: string[],
  status: UITurn['status'] = 'running',
  reason?: UITurn['reason'],
  finalAssistantId?: string,
): UITurn {
  return {
    id: 'turn:1',
    turn: 1,
    startSeq: 1,
    startedAt: '2026-09-25T00:00:00.000Z',
    status,
    nodeIds,
    ...(reason ? { reason } : {}),
    ...(finalAssistantId ? { finalAssistantId } : {}),
    usage,
    inherited: false,
    forkable: true,
  }
}

async function mount(store: ConversationProjectionStore) {
  await act(async () => root.render(createElement(Probe, { store })))
}

async function update(store: ConversationProjectionStore, projection: Parameters<typeof store.update>[0]) {
  await act(async () => store.update(projection))
}

const rendered = () => Array.from(host.querySelectorAll<HTMLElement>('[data-node-id]'))
const ids = () => rendered().map((item) => item.dataset.nodeId)
const byId = (id: string) => host.querySelector<HTMLElement>(`[data-node-id="${id}"]`)
const turnElement = () => host.querySelector<HTMLElement>('[data-testid="conversation-turn"]')

type Tool = Extract<UINode, { kind: 'tool' }>

const readGroup = (size: number): Tool[] =>
  Array.from({ length: size }, (_, index) => ({
    kind: 'tool',
    id: `tool-${index}`,
    seq: index + 1,
    toolUseId: `tool-${index}`,
    name: 'read',
    status: 'completed',
    summary: 'read',
    argsPreview: JSON.stringify({ path: `example-${index}.txt` }),
    resultPreview: `Recorded output ${index}`,
  }))

function executedToolTrace(tools: readonly Tool[], importedIds: readonly string[] = []): UISpan {
  const base = { status: 'completed', startedAt: '2026-09-25T00:00:00.000Z' } as const
  return {
    ...base,
    id: 'trace',
    name: 'Turn',
    kind: 'turn',
    startSeq: 1,
    children: tools.map(({ id, name, toolUseId, seq }) => ({
      ...base,
      id: `span:${id}`,
      kind: 'tool',
      name,
      toolUseId,
      ...(!importedIds.includes(id) ? { effectId: `effect:${id}` } : {}),
      startSeq: seq,
      children: [],
    })),
  }
}

const toolGroupCases = (['read', 'mixed'] as const).flatMap((kind) =>
  [10, 100, 500].map((size) => [size, kind] as const),
)
it.each(toolGroupCases)(
  'mounts the details of %i %s tool rows when needed and retains them',
  async (size, kind) => {
    const names = kind === 'mixed' ? ['find', 'ls', 'grep', 'read', 'mcp__fixture__find'] : ['read']
    const tools = readGroup(size).map((node, index) => {
      const name = names[index % names.length] ?? 'read'
      return { ...node, name, summary: name }
    })
    const nodes: UINode[] = [...tools, { kind: 'assistant', id: 'answer', seq: size + 1, text: 'Done' }]
    const nodeIds = nodes.map(({ id }) => id)
    const current = {
      ...turn(nodeIds, 'completed', 'completed', 'answer'),
      ...(kind === 'mixed' ? { trace: executedToolTrace(tools) } : {}),
    }
    const button = (id: string, scope: ParentNode = host) => {
      const element = scope.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
      if (!element) throw new Error(`Missing button ${id}`)
      return element
    }
    const click = (element: HTMLButtonElement) => act(async () => element.click())
    const output = () => [...host.querySelectorAll('[data-testid="tool-output-text"]')]
    const draw = (records = nodes) =>
      act(async () =>
        root.render(createElement(ConversationMessages, { t: zhT, nodes: records, turns: [current] })),
      )
    await draw()
    const eager = size === 10 ? tools : tools.filter(({ name }) => name === 'mcp__fixture__find')
    const eagerOutputs = eager.map((item) => item.resultPreview)
    const outputText = () => output().map((item) => item.textContent)
    expect(outputText()).toEqual(eagerOutputs)
    const process = button('turn-process-toggle')
    const group = button('turn-activity-toggle')
    const first = byId('tool-0')
    if (!first) throw new Error('Missing first tool')
    const detail = button('tool-detail-toggle', first)
    expect(ids()).toEqual(nodeIds)
    expect(byId('answer')?.textContent).toContain('Done')
    expect([process.getAttribute('aria-expanded'), group.getAttribute('aria-expanded')]).toEqual([
      'false',
      'false',
    ])
    expect(group.type).toBe('button')
    await click(process)
    expect(outputText()).toEqual(eagerOutputs)
    await click(group)
    expect(outputText()).toEqual(eagerOutputs)
    expect(byId('tool-0')).toBe(first)
    expect(button('tool-detail-toggle', first)).toBe(detail)
    detail.focus()
    await click(detail)
    expect(document.activeElement).toBe(detail)
    const firstOutput = first.querySelector('[data-testid="tool-output-text"]')
    if (!firstOutput) throw new Error('Missing first tool output')
    expect(firstOutput.textContent).toBe(tools[0]?.resultPreview)
    const openedCount = size === 10 ? size : eager.length + 1
    expect(output()).toHaveLength(openedCount)
    const selection = document.getSelection()
    const range = document.createRange()
    range.selectNodeContents(firstOutput)
    selection?.addRange(range)
    await draw(
      nodes.map((node) =>
        node.kind === 'tool' && node.id === 'tool-0' ? { ...node, resultPreview: 'Updated output' } : node,
      ),
    )
    expect(firstOutput.textContent).toBe(tools[0]?.resultPreview)
    await act(async () => {
      selection?.removeAllRanges()
      document.dispatchEvent(new Event('selectionchange'))
    })
    expect(firstOutput.textContent).toBe('Updated output')
    await draw()

    const raw = first.querySelector('[data-testid="tool-raw-args"]')
    const scroller = first.querySelector<HTMLElement>('[data-testid="tool-detail-text"]')
    if (!scroller) throw new Error('Missing first tool detail')
    scroller.scrollTop = 12
    const rawFold = raw?.closest('.agh-disclosure')
    const rawToggle = rawFold?.querySelector<HTMLButtonElement>('button')
    if (!rawToggle) throw new Error('Missing raw arguments toggle')
    rawToggle.focus()
    expect(document.activeElement).toBe(rawToggle)
    await click(rawToggle)
    await click(group)
    await click(process)
    await click(process)
    await click(group)
    expect(output()).toHaveLength(openedCount)
    expect(detail.getAttribute('aria-expanded')).toBe('true')
    expect(rawToggle.getAttribute('aria-expanded')).toBe('true')
    await click(detail)
    expect(detail.getAttribute('aria-expanded')).toBe('false')
    await click(detail)
    expect(first.querySelector('[data-testid="tool-output-text"]')).toBe(firstOutput)
    expect(scroller.scrollTop).toBe(12)
    expect(rawToggle.getAttribute('aria-expanded')).toBe('true')

    for (const [index, row] of rendered().slice(1, size).entries()) {
      await click(button('tool-detail-toggle', row))
      const tool = tools[index + 1]
      expect(row.querySelector('[data-testid="tool-output-text"]')?.textContent).toBe(tool?.resultPreview)
      expect(row.querySelector('[data-testid="tool-raw-args"]')?.textContent).toContain(
        `example-${index + 1}.txt`,
      )
    }
    const outputs = output()
    expect(outputs.map((item) => item.textContent)).toEqual(tools.map((item) => item.resultPreview))
    await click(group)
    await click(group)
    expect(output().every((element, index) => element === outputs[index])).toBe(true)
    await act(async () => root.render(null))
    expect(host.childElementCount).toBe(0)
  },
)

it('keeps host tool cards registered and reveals a previously hidden search in the attention row', async () => {
  const variants: Partial<Tool>[] = [
    { name: 'find' },
    { name: 'ls' }, // There is no local execution effect for this imported call.
    { name: 'grep', depth: 1 },
    { name: 'find' }, // The host uses an expansion callback.
    { name: 'ls' }, // The host supplies a custom presentation.
    { name: 'grep' }, // The host appends a reply to the result.
    { name: 'find', status: 'cancelled' },
    { name: 'grep' }, // A child session has its own call with the same tool ID and sequence.
    { name: 'ls', status: 'failed' },
    { name: 'find' },
  ]
  const tools = readGroup(51).map((node, index) => ({ ...node, ...variants[index] }))
  const nodes: UINode[] = [...tools, { kind: 'assistant', id: 'answer', seq: 52, text: 'Done' }]
  const trace = executedToolTrace(tools, ['tool-1', 'tool-7'])
  const child = executedToolTrace(tools.filter(({ id }) => id === 'tool-7'))
  trace.children.push({ ...child, id: 'child-session', kind: 'subagent' })
  const nodeIds = nodes.map(({ id }) => id)
  const current = { ...turn(nodeIds, 'completed', 'completed', 'answer'), trace }
  const registrations = new Map<string, symbol>()
  function Contribution({ id, children }: { id: string; children?: ReactNode }) {
    useEffect(() => {
      registrations.set(id, Symbol(id))
      return () => {
        registrations.delete(id)
      }
    }, [id])
    return children ?? null
  }
  const renderNode: ConversationMessagesProps['renderNode'] = (node, native) =>
    node.kind === 'tool' ? createElement(Contribution, { id: node.id }, native) : native
  const renderTool: ConversationMessagesProps['renderTool'] = (node) =>
    createElement(ConversationToolCard, {
      node,
      t: zhT,
      ...(node.id === 'tool-3' ? { onExpandedChange: () => undefined } : {}),
      ...(node.id === 'tool-4' ? { presentation: { name: 'Custom list', summary: 'Custom summary' } } : {}),
      ...(node.id === 'tool-5' ? { resultAppendix: 'Recorded reply' } : {}),
    })
  const draw = (shown: boolean, records = nodes) =>
    act(async () =>
      root.render(
        createElement(ConversationMessages, {
          nodes: records,
          turns: [current],
          t: zhT,
          renderNode,
          renderTool,
          keepNodeVisible: (node) => shown && node.id === 'tool-0',
        }),
      ),
    )
  const output = (id = 'tool-0') => byId(id)?.querySelector('[data-testid="tool-output-text"]')
  await draw(false)
  const registered = new Map(registrations)
  const row = byId('tool-0')
  expect([...registrations.keys()]).toEqual(tools.map(({ id }) => id))
  expect(output()).toBeNull()
  for (const { id, resultPreview } of tools.slice(1, variants.length - 1))
    expect(output(id)?.textContent).toBe(resultPreview)
  expect(output('tool-9')).toBeNull()

  await draw(true)
  expect(byId('tool-0')).toBe(row)
  expect(row?.parentElement?.hidden).toBe(false)
  expect(registrations).toEqual(registered)
  const detail = row?.querySelector<HTMLButtonElement>('[data-testid="tool-detail-toggle"]')
  await act(async () => detail?.click())
  const initialOutput = output()
  if (!initialOutput) throw new Error('Missing revealed output')
  const selection = document.getSelection()
  const range = document.createRange()
  range.selectNodeContents(initialOutput)
  selection?.addRange(range)
  const refreshed = nodes.map((node) =>
    node.kind === 'tool' && node.id === 'tool-0' ? { ...node, resultPreview: 'Updated output' } : node,
  )
  await draw(true, refreshed)
  expect(output()?.textContent).toBe('Recorded output 0')
  await act(async () => {
    selection?.removeAllRanges()
    document.dispatchEvent(new Event('selectionchange'))
  })
  expect(output()?.textContent).toBe('Updated output')

  await draw(false, refreshed)
  expect(output()).toBe(initialOutput)
  expect(detail?.getAttribute('aria-expanded')).toBe('true')
  expect(registrations).toEqual(registered)

  await draw(
    false,
    refreshed.map((node) =>
      node.kind === 'tool' && node.id === 'tool-9' ? { ...node, status: 'running' } : node,
    ),
  )
  const runningOutput = output('tool-9')
  expect(runningOutput?.textContent).toBe('Recorded output 9')
  await draw(false, refreshed)
  expect(output('tool-9')).toBe(runningOutput)
  await act(async () => root.render(null))
  expect(registrations.size).toBe(0)
})

it.each(['running', 'completed'] as const)(
  'keeps a long %s turn without an answer available',
  async (status) => {
    const reads = readGroup(50)
    const current = turn(
      reads.map(({ id }) => id),
      status,
    )
    await act(async () =>
      root.render(createElement(ConversationMessages, { t: zhT, nodes: reads, turns: [current] })),
    )
    expect(host.querySelector('[data-testid="turn-process-toggle"]')?.getAttribute('aria-expanded')).toBe(
      'true',
    )
    expect(host.querySelectorAll('[data-testid="tool-output-text"]')).toHaveLength(reads.length)
  },
)

describe('conversation projection store', () => {
  it('renders persisted delegation attribution after rebuilding the projection store', async () => {
    document.documentElement.lang = 'zh-CN'
    const node: UINode = {
      kind: 'tool',
      id: 'role',
      seq: 2,
      toolUseId: 'spawn',
      name: 'subagent_spawn',
      status: 'completed',
      summary: 'Delegated investigation',
      delegatedRole: { ref: '@fixture/roles#reader', title: { en: 'Reader', 'zh-CN': '读者' } },
      delegatedTask: {
        childKey: 'internal-child',
        task: '核查偏差证据\n供子代理执行的详细步骤',
        status: 'running',
      },
      resultPreview: 'started internal-child; follow up with subagent_send_message',
    }
    const projection = {
      sessionId: 'roles',
      upto: 3,
      opState: null,
      pendingInputs: [],
      nodes: [node],
      turns: [turn(['role'], 'completed', 'completed')],
    }
    await mount(createConversationProjectionStore(projection))
    for (const hint of host.querySelectorAll('.delegation-card p'))
      expect(hint.textContent).not.toContain('subagent_send_message')
    expect(host.querySelector('.delegation-card pre')?.textContent).toBe(node.resultPreview)
    expect(host.textContent).toContain('跟进时请引用此任务编号。')
    expect(host.textContent).toContain('由 读者 处理')
    expect(host.querySelector('[data-testid="delegation-card"]')?.getAttribute('data-status')).toBe('running')
    expect(host.querySelector('.delegation-card button')?.textContent).toBe('查看子任务')
    expect(host.querySelector('.delegation-card > p')?.textContent).toBe('核查偏差证据')
    const details = host.querySelector<HTMLElement>('.delegation-card .agh-expand-track')
    expect(details?.getAttribute('aria-hidden')).toBe('true')
    expect(details?.inert).toBe(true)
    await act(async () => root.unmount())
    root = createRoot(host)
    sessionStorage.clear()
    const store = createConversationProjectionStore(JSON.parse(JSON.stringify(projection)))
    await mount(store)
    expect(host.textContent).toContain('由 读者 处理')
    for (const status of ['completed', 'failed'] as const) {
      const notice: UINode = {
        kind: 'user',
        id: 'notice',
        seq: 4,
        origin: 'system',
        content: [],
        system: {
          source: 'agnes/child',
          type: 'child-completed',
          data: { childKey: 'internal-child', status },
          presentation: { kind: 'child-completed', status, label: '读者' },
          summary: 'internal-child',
        },
      }
      await update(store, { ...projection, nodes: [node, notice] })
      expect(host.querySelector('[data-testid="delegation-card"]')?.getAttribute('data-status')).toBe(status)
    }
    const continued = turn(['role'], 'completed', 'completed')
    const common = { startSeq: 1, startedAt: '2026-10-21T00:00:00.000Z' }
    continued.trace = {
      ...common,
      id: 'main',
      kind: 'turn',
      name: 'main',
      status: 'completed',
      children: [
        {
          ...common,
          id: 'child-span',
          kind: 'subagent',
          name: 'reader',
          status: 'completed',
          childSessionKey: 'internal-child',
          children: [
            {
              ...common,
              id: 'continued-turn',
              kind: 'turn',
              name: 'follow-up',
              status: 'running',
              children: [
                {
                  ...common,
                  id: 'child-tool',
                  kind: 'tool',
                  name: 'child_read',
                  status: 'completed',
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    }
    const completion: UINode = {
      kind: 'user',
      id: 'last-notice',
      seq: 4,
      origin: 'system',
      content: [],
      system: {
        source: 'agnes/child',
        type: 'child-completed',
        summary: 'Child completed',
        data: { childKey: 'internal-child' },
        presentation: { kind: 'child-completed', status: 'completed', label: '读者' },
      },
    }
    await update(store, { ...projection, nodes: [node, completion], turns: [continued] })
    expect(host.querySelector('[data-testid="delegation-card"]')?.getAttribute('data-status')).toBe('running')
    await act(async () => host.querySelector<HTMLButtonElement>('.delegation-card button')?.click())
    expect(host.querySelector('[data-testid="delegation-subtask"]')?.textContent).toContain('核查偏差证据')
    expect(host.querySelector('[data-testid="subtask-tool"]')?.textContent).toContain('child_read')
    expect(host.querySelectorAll('[data-testid="delegation-subtask"]')).toHaveLength(1)
    expect(host.querySelector('.delegation-subtask pre')?.textContent).toBe(node.resultPreview)
  })

  it('keeps ordered subtask views across overlapping traces and changes to the loaded window', async () => {
    const delegate = (id: string, childKey: string) =>
      ({
        kind: 'tool',
        id,
        seq: 1,
        name: 'subagent_spawn',
        toolUseId: id,
        status: 'completed',
        summary: id,
        delegatedTask: { childKey, task: `${id}\nfull task`, status: 'running' },
        resultPreview: id,
        argsPreview: 'arguments',
      }) satisfies UINode
    const notice = (id: string, childKey: string | number, status: 'completed' | 'failed'): UINode => ({
      kind: 'user',
      id,
      seq: 2,
      origin: 'system',
      content: [],
      system: {
        source: 'agnes/child',
        type: 'child-completed',
        summary: id,
        data: { childKey, id },
        presentation: { kind: 'child-completed', status, label: id },
      },
    })
    const span = (id: string, kind: UISpan['kind'], children: UISpan[] = []): UISpan => ({
      id,
      kind,
      name: id,
      children,
      status: 'completed',
      startSeq: 1,
      startedAt: '2026-10-21T00:00:00.000Z',
    })
    const match = (id: string, childSessionKey: string, ...children: UISpan[]) => ({
      ...span(id, 'subagent', children),
      childSessionKey,
    })
    const latest: UISpan = { ...span('latest', 'turn'), status: 'waiting' }
    const childTurn: UISpan = { ...span('b-turn', 'turn'), status: 'cancelled' }
    const nested = match('nested', 'b', childTurn)
    const first = match(
      'first',
      'a',
      span('early', 'turn'),
      latest,
      match('shadowed', 'a', span('ignored', 'turn'), nested),
    )
    const last = match('last', 'a', span('detail', 'tool'))
    const turns = [{ ...turn([]), trace: span('root', 'turn', [first, last]) }]
    const role = { ref: '@fixture/roles#reader', title: { en: 'Reader', 'zh-CN': '读者' } }
    const a = { ...delegate('new', 'a'), delegatedRole: role }
    const b = { ...delegate('second', 'b'), delegatedRole: role }
    const old = delegate('old', 'a')
    const done = notice('done', 'a', 'completed')
    const failed = notice('failed', 'a', 'failed')
    const orphan = notice('orphan', 'c', 'completed')
    const stream = { kind: 'assistant', id: 'stream', seq: 3, text: 'one', streaming: true } satisfies UINode
    let views: ReadonlyMap<string, SubtaskView> = new Map()
    function Capture() {
      views = useContext(Subtasks)
      return null
    }
    const render = async (nodes: UINode[], history: UITurn[] = turns) => {
      await act(async () =>
        root.render(
          createElement(ConversationMessages, {
            t: zhT,
            nodes: [...nodes, stream],
            turns: history,
            visibleNodeIds: [stream.id],
            renderNode: () => createElement(Capture),
          }),
        ),
      )
      return views
    }
    const nodes = [orphan, old, b, a, done, failed, notice('invalid', 1, 'completed')]
    const initial = await render(nodes)
    expect([...initial.keys()]).toEqual(['a', 'b', 'c'])
    expect(initial.get('a')).toEqual({
      status: 'running',
      task: 'new\nfull task',
      role,
      trace: last.children,
      technical: 'new\n\narguments',
    })
    expect(initial.get('b')).toMatchObject({ status: 'cancelled', trace: nested.children })
    stream.text += ' two'
    expect(await render(nodes)).toBe(initial)
    latest.status = 'failed'
    a.delegatedTask.task = 'changed'
    last.children.push(span('more', 'tool'))
    const changed = await render(nodes)
    expect(changed.get('b')).toBe(initial.get('b'))
    expect(changed.get('a')).toMatchObject({ status: 'failed', task: 'changed', trace: last.children })
    expect(initial.get('a')?.trace).toHaveLength(1)
    expect(await render([orphan, a, b, done, failed])).toBe(changed)
    const moved = await render([orphan, b, a, done, failed])
    expect([...moved.keys()]).toEqual(['b', 'a', 'c'])
    expect(moved.get('a')).toBe(changed.get('a'))
    expect((await render([b, a, done, failed], [])).get('a')?.status).toBe('failed')
    const reordered = await render([old, b, a, failed, done], [])
    expect([...reordered.keys()]).toEqual(['a', 'b'])
    expect(reordered.get('a')?.status).toBe('completed')
    const fallback = await render([a, b, old, done, failed])
    expect(fallback.get('a')).toEqual({
      status: 'failed',
      task: 'failed',
      trace: [],
      technical: JSON.stringify({ childKey: 'a', id: 'failed' }, null, 2),
    })
    const history = [{ ...turn([]), trace: match('parent', 'a', nested) }]
    const pair = await render([a, b], history)
    childTurn.status = 'completed'
    const updated = await render([a, b], history)
    expect(updated.get('a')?.trace).toEqual([nested])
    expect(updated.get('b')).toMatchObject({ status: 'completed', trace: [childTurn] })
    expect(pair.get('a')?.trace).toMatchObject([{ children: [{ status: 'cancelled' }] }])
    expect(pair.get('b')).toMatchObject({ status: 'cancelled', trace: [{ status: 'cancelled' }] })
    expect([...(await render([orphan])).keys()]).toEqual(['c'])
    expect((await render([])).size).toBe(0)
  })

  it('replaces same-ID stream and business states in place, one article per source ID', async () => {
    const user: UINode = {
      kind: 'user',
      id: 'u1',
      seq: 1,
      content: [
        { type: 'text', text: 'ask' },
        { type: 'text', text: 'again' },
      ],
    }
    const assistant: UINode = {
      kind: 'assistant',
      id: 'a1',
      seq: 2,
      thinking: 'checking',
      text: 'first',
      streaming: true,
    }
    const tool: UINode = {
      kind: 'tool',
      id: 't1',
      seq: 3,
      toolUseId: 'call-1',
      name: 'read_file',
      status: 'running',
      summary: 'reading',
    }
    const approval: UINode = {
      kind: 'approval',
      id: 'p1',
      seq: 4,
      state: 'pending',
      summary: 'allow?',
      risk: 'unknown',
      options: ['allow_once'],
    }
    const store = createConversationProjectionStore({
      sessionId: 'one',
      nodes: [user, assistant, tool, approval],
      turns: [turn(['u1', 'a1', 't1', 'p1'])],
    })
    await mount(store)
    expect([...ids()].sort()).toEqual(['a1', 'p1', 't1', 'u1'])
    expect(byId('u1')?.querySelector('.node-body')?.textContent).toBe('ask\nagain')
    expect(byId('a1')?.dataset.streaming).toBe('true')
    expect(turnElement()?.dataset.status).toBe('running')
    const articles = new Map(ids().map((id) => [id, byId(id as string)]))

    const settled = {
      sessionId: 'one',
      nodes: [
        user,
        { ...assistant, text: 'first second', streaming: false },
        { ...tool, status: 'completed' as const, summary: 'read' },
        { ...approval, state: 'decided' as const, decision: { verdict: 'allowed-once', via: 'user' } },
      ] satisfies UINode[],
      turns: [turn(['u1', 'a1', 't1', 'p1'], 'completed', 'completed', 'a1')],
    }
    await update(store, settled)
    await update(store, settled)
    expect(new Set(ids()).size).toBe(4)
    expect(rendered()).toHaveLength(4)
    for (const [id, article] of articles) expect(byId(id as string)).toBe(article)
    expect(byId('a1')?.querySelector('.node-body')?.textContent).toBe('first second')
    expect(byId('a1')?.dataset.streaming).toBe('false')
    expect(byId('a1')?.closest('.turn-final')).not.toBeNull()
    expect(byId('t1')?.dataset.status).toBe('completed')
    expect(byId('p1')?.dataset.state).toBe('decided')
    expect(turnElement()?.dataset.status).toBe('completed')
  })

  it('follows out-of-order projections and history prepends without duplicates', async () => {
    const latest: UINode = { kind: 'assistant', id: 'a2', seq: 4, text: 'latest' }
    const user: UINode = { kind: 'user', id: 'u1', seq: 1, content: [{ type: 'text', text: 'earlier' }] }
    const lost: UINode = { kind: 'assistant', id: 'a1', seq: 2, text: '', lostChars: 7 }
    const store = createConversationProjectionStore({ sessionId: 'one', nodes: [latest] })
    await mount(store)
    expect(ids()).toEqual(['a2'])
    await update(store, { sessionId: 'one', nodes: [user, lost, latest] })
    expect(ids()).toEqual(['u1', 'a1', 'a2'])
    expect(byId('a1')?.textContent).toContain('输出中断，至少 7 字未保存')
    expect(byId('a2')?.querySelector('.node-body')?.textContent).toBe('latest')
    await update(store, { sessionId: 'one', nodes: [latest, user, lost] })
    expect(ids()).toEqual(['a2', 'u1', 'a1'])
    const oldest: UINode = { kind: 'user', id: 'u0', seq: 0, content: [{ type: 'text', text: 'oldest' }] }
    await update(store, { sessionId: 'one', nodes: [oldest, latest, user, lost] })
    expect(ids()).toEqual(['u0', 'a2', 'u1', 'a1'])
    expect(new Set(ids()).size).toBe(4)
  })

  it('replaces all message and turn state when the session changes', async () => {
    const store = createConversationProjectionStore({
      sessionId: 'one',
      nodes: [{ kind: 'assistant', id: 'a1', seq: 1, text: 'old' }],
      turns: [turn(['a1'], 'completed', 'completed', 'a1')],
    })
    await mount(store)
    expect(turnElement()).not.toBeNull()
    await update(store, {
      sessionId: 'two',
      nodes: [{ kind: 'assistant', id: 'a1', seq: 1, text: 'new' }],
    })
    expect(ids()).toEqual(['a1'])
    expect(byId('a1')?.querySelector('.node-body')?.textContent).toBe('new')
    expect(turnElement()).toBeNull()
    await update(store, { sessionId: 'two', nodes: [] })
    expect(ids()).toEqual([])
  })

  it.each([
    ['cancelled', 'aborted'],
    ['failed', 'error'],
    ['completed', 'completed'],
  ] as const)('keeps the %s terminal content and status stable', async (turnStatus, reason) => {
    const running: UINode = { kind: 'assistant', id: 'a1', seq: 1, text: 'partial', streaming: true }
    const store = createConversationProjectionStore({
      sessionId: 'one',
      nodes: [running],
      turns: [turn(['a1'])],
    })
    await mount(store)
    expect(byId('a1')?.dataset.streaming).toBe('true')
    // A terminal turn ends streaming even when the last delta never cleared the node flag.
    const terminal = { sessionId: 'one', nodes: [running], turns: [turn(['a1'], turnStatus, reason, 'a1')] }
    await update(store, terminal)
    await update(store, terminal)
    expect(ids()).toEqual(['a1'])
    expect(byId('a1')?.querySelector('.node-body')?.textContent).toBe('partial')
    expect(byId('a1')?.dataset.streaming).toBe('false')
    expect(turnElement()?.dataset.status).toBe(turnStatus)
  })

  it('keeps context-only and empty settled assistant nodes out of chat while retaining the source projection', async () => {
    const nodes: UINode[] = [
      { kind: 'context', id: 'ctx', seq: 1, text: 'private context' },
      { kind: 'context-sections', id: 'sections', seq: 2, sections: [] },
      { kind: 'slot', id: 'slot', fill: { slot: 'tool.card.inline', extId: 'plugin-a', payload: {} } },
      { kind: 'contribute-conflict', id: 'conflict', seq: 3, key: 'memory', ops: ['replace'] },
      {
        kind: 'artifact',
        id: 'artifact',
        seq: 4,
        name: 'report.md',
        ref: { sha256: 'a'.repeat(64), size: 3, mime: 'text/markdown' },
      },
      { kind: 'compaction', id: 'compaction', seq: 5, range: [1, 4] },
      { kind: 'assistant', id: 'blank', seq: 6, text: '  ' },
    ]
    const store = createConversationProjectionStore({ sessionId: 'one', nodes, meta: { hasEarlier: true } })
    await mount(store)
    expect(ids()).toEqual(['slot', 'conflict', 'artifact', 'compaction'])
    expect(rendered().map((item) => item.dataset.nodeKind)).toEqual([
      'slot',
      'contribute-conflict',
      'artifact',
      'compaction',
    ])
    expect([...conversationNodes(nodes).keys()]).toEqual(ids())
    expect(store.getSnapshot().nodes).toBe(nodes)
    expect(store.getSnapshot().meta?.hasEarlier).toBe(true)
  })

  it('unsubscribes from the projection store when the reader unmounts', async () => {
    const store = createConversationProjectionStore({ sessionId: 'one', nodes: [] })
    const subscribe = store.subscribe
    let active = 0
    const tracked: ConversationProjectionStore = {
      ...store,
      subscribe: (listener) => {
        active++
        const dispose = subscribe(listener)
        return () => {
          active--
          dispose()
        }
      },
    }
    await mount(tracked)
    expect(active).toBe(1)
    await act(async () => root.render(createElement('output', null, 'unmounted')))
    expect(active).toBe(0)
    await update(store, { sessionId: 'two', nodes: [{ kind: 'assistant', id: 'a2', seq: 1, text: 'late' }] })
    expect(host.querySelector('output')?.textContent).toBe('unmounted')
  })
})
