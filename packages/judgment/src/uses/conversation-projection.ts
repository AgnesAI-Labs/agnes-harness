import { createHash } from 'node:crypto'
import { type PluginProjectionDef, redactSecrets } from '@agnes/extension-api'
import { isParentAgentInput } from '@agnes/protocol/input-author'
import { object } from '../questions.js'
import { redactedWindow } from './redacted-window.js'

export const AUTHORIZATION_HISTORY = 'rules.authorization.history'
export const CONVERSATION = 'stop.conversation'
type Receipt = { id: string; token: string; commandId?: string; present: boolean; delivered: boolean }
export type ConversationState = {
  referenceId?: string
  legacyPrompts?: boolean
  awaitingDelegation: boolean
  sessionKey: string
  lostScopesOverflow?: boolean
  lostScopes: string[]
  trusted_user_inputs: {
    messageId?: string
    attachmentOnly?: boolean
    completed?: boolean
    fullHistoricalText?: boolean
    automatedTrigger?: boolean
    triggerIncomplete?: boolean
    triggerText?: string
    complete: boolean
    seq: number
    source: string
    lane: string
    kind: string
    text: string
  }[]
  child: boolean
  request: { seq: number; text: string } | null
  reply: { seq: number; text: string; hasTools: boolean } | null
  continuedSeq: number
  goalSources: string[]
  queued: Receipt[]
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const textOf = (content: unknown) =>
  Array.isArray(content)
    ? content
        .flatMap((block) =>
          object(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : [],
        )
        .join('\n')
    : ''

// Inbox reference excerpts become separate system/untrusted messages on delivery.
const humanTextOf = (content: unknown) =>
  textOf(
    Array.isArray(content) ? content.filter((block) => object(block) && block.reference === undefined) : [],
  )

/** Principal provenance, rather than text or a command id, establishes human input. */
export function humanSource(actor: unknown, origin: unknown, trust: unknown, kind: unknown): string | null {
  if (
    origin !== 'principal' ||
    trust !== 'trusted' ||
    !['prompt', 'steer'].includes(String(kind)) ||
    !object(actor) ||
    typeof actor.id !== 'string' ||
    typeof actor.role !== 'string' ||
    isParentAgentInput(actor.attrs) ||
    actor.role === 'extension'
  )
    return null
  return hash([
    actor.id,
    actor.org,
    actor.role,
    actor.deptPath,
    object(actor.attrs) ? Object.entries(actor.attrs).sort(([a], [b]) => a.localeCompare(b)) : [],
  ])
}
/** Session creation records a surface attribute; an authenticated prompt may arrive via another surface. */
export function authorizationSource(actor: unknown): string | null {
  if (!object(actor)) return null
  const attrs = object(actor.attrs) ? { ...actor.attrs } : {}
  delete attrs.surface
  delete attrs.unattendedApproval
  delete attrs.interaction
  return humanSource({ ...actor, attrs }, 'principal', 'trusted', 'prompt')
}

export const authorityScope = (source: string, lane: string) => hash([source, lane])

function goal(sources: string[], source: string, text: string): string[] {
  if (!/^\/goal(?:\s|$)/.test(text)) return sources
  const command = text.slice(5).trim()
  if (!command || command === 'show') return sources
  if (command === 'clear') return sources.filter((value) => value !== source)
  return sources.includes(source) ? sources : [...sources, source]
}

function automatedTrigger(state: ConversationState, lane: string, triggerText: string, incomplete: boolean) {
  const changed = state.trusted_user_inputs.some(
    (x) =>
      x.lane === lane &&
      (!x.automatedTrigger || x.triggerText !== triggerText || x.triggerIncomplete !== incomplete),
  )
  if (!changed) return state
  return {
    ...state,
    trusted_user_inputs: state.trusted_user_inputs.map((x) =>
      x.lane === lane
        ? {
            ...x,
            automatedTrigger: true,
            triggerText,
            triggerIncomplete: incomplete,
          }
        : x,
    ),
  }
}

/** The registry requires unchanged reducer content to retain its original object identity. */
function retainUnchanged(state: ConversationState, next: ConversationState): ConversationState {
  const same =
    state.legacyPrompts === next.legacyPrompts &&
    state.awaitingDelegation === next.awaitingDelegation &&
    state.sessionKey === next.sessionKey &&
    state.lostScopes === next.lostScopes &&
    state.lostScopesOverflow === next.lostScopesOverflow &&
    state.trusted_user_inputs === next.trusted_user_inputs &&
    state.child === next.child &&
    state.continuedSeq === next.continuedSeq &&
    state.request?.seq === next.request?.seq &&
    state.request?.text === next.request?.text &&
    state.reply?.seq === next.reply?.seq &&
    state.reply?.text === next.reply?.text &&
    state.reply?.hasTools === next.reply?.hasTools &&
    state.goalSources.length === next.goalSources.length &&
    state.goalSources.every((source, index) => source === next.goalSources[index]) &&
    state.queued.length === next.queued.length &&
    state.queued.every((item, index) => {
      const other = next.queued[index]
      return (
        other !== undefined &&
        item.id === other.id &&
        item.token === other.token &&
        item.commandId === other.commandId &&
        item.present === other.present &&
        item.delivered === other.delivered
      )
    })
  return same ? state : next
}

export function createConversationProjection(
  owner: string,
  history = false,
): PluginProjectionDef<ConversationState> {
  const marker = `x/${owner}/stop.continued`
  const projection: PluginProjectionDef<ConversationState> = {
    name: history ? AUTHORIZATION_HISTORY : CONVERSATION,
    stateVersion: 12,
    inputEventTypes: [
      'session/start',
      'user/message',
      'assistant/message',
      'inbox',
      'turn/end',
      'x/core/input-delivered-by',
      'x/core/input-references',
      'x/core/human-fork',
      marker,
    ],
    maxStateBytes: 262144,
    stateSchema: {
      type: 'object',
      required: [
        'awaitingDelegation',
        'sessionKey',
        'lostScopes',
        'trusted_user_inputs',
        'child',
        'request',
        'reply',
        'continuedSeq',
        'goalSources',
        'queued',
      ],
      additionalProperties: false,
      properties: {
        referenceId: { type: 'string' },
        legacyPrompts: { type: 'boolean' },
        awaitingDelegation: { type: 'boolean' },
        sessionKey: { type: 'string' },
        lostScopesOverflow: { type: 'boolean' },
        lostScopes: { type: 'array', maxItems: 128 },
        trusted_user_inputs: { type: 'array', ...(history ? {} : { maxItems: 8 }) },
        child: { type: 'boolean' },
        request: {},
        reply: {},
        continuedSeq: { type: 'integer', minimum: 0 },
        goalSources: { type: 'array', items: { type: 'string' } },
        queued: { type: 'array' },
      },
    },
    init: () => ({
      legacyPrompts: false,
      awaitingDelegation: false,
      sessionKey: '',
      lostScopesOverflow: false,
      lostScopes: [],
      trusted_user_inputs: [],
      child: false,
      request: null,
      reply: null,
      continuedSeq: 0,
      goalSources: [],
      queued: [],
    }),
    apply(state, event) {
      const data = event.data
      if (
        event.type === 'session/start' &&
        event.origin === 'system' &&
        event.trust === 'trusted' &&
        object(data)
      )
        return retainUnchanged(state, {
          ...state,
          sessionKey: typeof data.key === 'string' ? data.key : '',
          trusted_user_inputs: state.trusted_user_inputs.length ? [] : state.trusted_user_inputs,
          lostScopesOverflow: false,
          lostScopes: state.lostScopes.length ? [] : state.lostScopes,
          legacyPrompts: Object.hasOwn(data, 'delegation'),
          awaitingDelegation:
            Object.hasOwn(data, 'delegation') || Object.hasOwn(data, 'fork') || Object.hasOwn(data, 'parent'),
          child: ['parent', 'delegation', 'fork'].some((key) => Object.hasOwn(data, key)),
        })
      if (
        event.type === marker &&
        (event.origin === `ext:${owner}` || event.origin === 'system') &&
        object(data) &&
        Number.isSafeInteger(data.requestSeq) &&
        Number(data.requestSeq) > 0
      )
        return retainUnchanged(state, {
          ...state,
          continuedSeq: Math.max(state.continuedSeq, Number(data.requestSeq)),
        })
      if (event.type === 'inbox' && event.origin === 'system' && event.trust === 'trusted') {
        let goalSources = state.goalSources
        const queued = state.queued.map((item) => ({ ...item, present: false }))
        const items = object(data) && Array.isArray(data.items) ? data.items : []
        for (const item of items) {
          if (!object(item)) continue
          const source = humanSource(
            item.actor,
            item.origin ?? 'principal',
            item.trust ?? 'trusted',
            item.kind,
          )
          const text = humanTextOf(item.content).trim()
          if (!source || !/^\/goal(?:\s|$)/.test(text) || typeof item.itemId !== 'string') continue
          const seen = queued.find((receipt) => receipt.id === item.itemId)
          if (seen) {
            seen.present = true
            continue
          }
          goalSources = goal(goalSources, source, text)
          queued.push({
            id: item.itemId,
            token: hash([source, text]),
            present: true,
            delivered: false,
            ...(typeof item.commandId === 'string' && item.commandId ? { commandId: item.commandId } : {}),
          })
        }
        // A drain is recorded before delivery: retain undelivered receipts so an old command
        // cannot undo a later clear when it subsequently appears as user/message.
        return retainUnchanged(state, {
          ...state,
          goalSources,
          queued: queued.filter((item) => item.present || !item.delivered),
        })
      }
      if (!object(data)) return state
      if (event.type === 'x/core/human-fork' && event.origin === 'system' && event.trust === 'trusted')
        return state.awaitingDelegation || state.legacyPrompts
          ? { ...state, awaitingDelegation: false, legacyPrompts: false }
          : state
      if (
        event.type === 'x/core/input-delivered-by' &&
        event.origin === 'system' &&
        event.trust === 'trusted' &&
        Array.isArray(data.messageIds)
      ) {
        const ids = new Set(data.messageIds)
        const kept = state.trusted_user_inputs.filter(
          (x) => x.messageId === undefined || !ids.has(x.messageId),
        )
        if (kept.length === state.trusted_user_inputs.length) return state
        // Older hosts identified application delivery in a separate row after the messages.
        let next = { ...state, trusted_user_inputs: kept }
        for (const input of state.trusted_user_inputs) {
          if (input.messageId === undefined || !ids.has(input.messageId)) continue
          const text = redactedWindow(input.text, 512, 'first')
          next = automatedTrigger(next, input.lane, text, !input.complete || text !== input.text)
        }
        return next
      }
      const lane = event.lane ?? 'main'
      if (
        event.type === 'turn/end' &&
        event.origin === 'system' &&
        event.trust === 'trusted' &&
        data.reason === 'completed'
      ) {
        if (!state.trusted_user_inputs.some((x) => x.lane === lane && !x.completed)) return state
        return {
          ...state,
          trusted_user_inputs: state.trusted_user_inputs.map((x) =>
            x.lane === lane ? { ...x, completed: true } : x,
          ),
        }
      }
      if (
        event.type === 'x/core/input-references' &&
        event.origin === 'system' &&
        event.trust === 'trusted'
      ) {
        const body = state.trusted_user_inputs.at(-1)
        if (
          body &&
          body.lane === lane &&
          body.messageId === data.bodyId &&
          body.seq + 1 === event.seq &&
          typeof data.referenceId === 'string' &&
          data.referenceId.length <= 128
        )
          return { ...state, referenceId: data.referenceId }
        return state
      }
      if (event.type === 'user/message') {
        if (state.referenceId !== undefined) {
          const { referenceId, ...rest } = state
          state = rest
          if (
            event.id === referenceId &&
            event.origin === 'system' &&
            event.trust === 'untrusted' &&
            Array.isArray(data.content) &&
            data.content.length &&
            data.content.every((b) => object(b) && b.type === 'text' && b.reference !== undefined)
          )
            return state
        }
        const marked = isParentAgentInput(event.actor.attrs)
        // Unmarked prompts in a legacy delegated session lack direct authorship. Its human steers remain distinct.
        const legacy =
          (state.awaitingDelegation || state.legacyPrompts) && (data.kind ?? 'prompt') === 'prompt'
        const delegated = marked || legacy
        if (marked && (state.awaitingDelegation || state.legacyPrompts))
          state = { ...state, awaitingDelegation: false, legacyPrompts: false }
        else if (legacy && state.awaitingDelegation) state = { ...state, awaitingDelegation: false }

        const source = delegated
          ? null
          : humanSource(
              event.actor,
              event.origin,
              event.trust,
              data.kind === 'follow_up' ? 'steer' : (data.kind ?? 'prompt'),
            )
        const marker = data.deliveredBy
        const inlineApp =
          (event.origin === 'principal' || event.origin === 'system') &&
          object(marker) &&
          marker.kind === 'bundled-app' &&
          typeof marker.appId === 'string' &&
          marker.appId.length > 0 &&
          marker.appId.length <= 256 &&
          Object.keys(marker).length === 2
        const app =
          inlineApp || (object(event.actor.attrs) && event.actor.attrs.inputAuthor === 'application')
        if (!source || app) {
          if (
            (!app && !delegated && (event.origin !== 'system' || event.trust !== 'untrusted')) ||
            !['prompt', 'follow_up', 'steer'].includes(String(data.kind ?? 'prompt'))
          )
            return state
          const references =
            Array.isArray(data.content) && data.content.some((b) => object(b) && b.reference !== undefined)
          const rawTrigger = humanTextOf(data.content)
          const triggerText = redactedWindow(rawTrigger, 512, 'first')
          const incomplete = references || !rawTrigger.trim() || rawTrigger !== triggerText
          return automatedTrigger(state, lane, triggerText, incomplete)
        }
        const text = humanTextOf(data.content)
        const token = hash([source, text.trim()])
        const commandId = typeof data.commandId === 'string' && data.commandId ? data.commandId : undefined
        let consumed = false
        const queued = state.queued
          .map((item) => {
            // Only legacy receipt + legacy delivery may match without a command identity.
            if (consumed || item.delivered || item.token !== token || item.commandId !== commandId)
              return item
            consumed = true
            return { ...item, delivered: true }
          })
          .filter((item) => item.present || !item.delivered)
        // Keep the entire clean historical task, including restrictions beyond the live gate window.
        const intact =
          text.trim().length > 0 &&
          text.length <= 96 * 1024 &&
          redactSecrets(text) === text &&
          Array.isArray(data.content) &&
          data.content.every(
            (b) =>
              object(b) &&
              (b.type === 'text'
                ? b.reference === undefined
                : ['image', 'file', 'resource_link'].includes(String(b.type))),
          )
        const duplicate = state.trusted_user_inputs.some((x) => x.seq === event.seq)
        return retainUnchanged(state, {
          ...state,
          queued,
          trusted_user_inputs: duplicate
            ? state.trusted_user_inputs
            : [
                ...state.trusted_user_inputs,
                {
                  ...(Array.isArray(data.content) &&
                  data.content.length &&
                  data.content.every(
                    (b) => object(b) && ['image', 'file', 'resource_link'].includes(String(b.type)),
                  )
                    ? { attachmentOnly: true }
                    : {}),
                  complete: intact && text.length <= 2000,
                  ...(intact && text.length > 2000 ? { fullHistoricalText: true } : {}),
                  seq: event.seq,
                  messageId: event.id,
                  source: authorizationSource(event.actor)!,
                  lane: event.lane ?? 'main',
                  kind: String(data.kind ?? 'prompt'),
                  text: intact ? text : redactedWindow(text, 2000, 'first'),
                },
              ],
          goalSources: consumed ? state.goalSources : goal(state.goalSources, source, text.trim()),
          ...(data.kind === undefined || data.kind === 'prompt'
            ? { request: { seq: event.seq, text: redactedWindow(text, 2000, 'first') }, reply: null }
            : {}),
        })
      }
      if (event.type === 'assistant/message')
        return retainUnchanged(state, {
          ...state,
          reply: {
            seq: event.seq,
            text: redactedWindow(textOf(data.content), 8000, 'last'),
            hasTools: data.stopReason === 'tool_use',
          },
        })
      return state
    },
  }
  return {
    ...projection,
    apply(state, event) {
      const next = projection.apply(state, event)
      return next.trusted_user_inputs === state.trusted_user_inputs ? next : boundHistory(next, history)
    },
  }
}

type Input = ConversationState['trusted_user_inputs'][number]
const encodedBytes = new WeakMap<Input, number>()
// Reserve room in the 256 KiB projection for trigger, inbox and reply evidence. Short
// discussions can retain hundreds of messages; every evicted scope is explicitly incomplete.
function boundHistory(state: ConversationState, history: boolean): ConversationState {
  const inputs = state.trusted_user_inputs
  const minimum = history ? 0 : Math.max(0, inputs.length - 8)
  let first = inputs.length
  let bytes = 2
  while (first > minimum) {
    const row = inputs[first - 1]!
    let size = encodedBytes.get(row)
    if (size === undefined) {
      size = Buffer.byteLength(JSON.stringify(row)) + 1
      encodedBytes.set(row, size)
    }
    if (bytes + size > 96 * 1024) break
    bytes += size
    first--
  }
  if (!first) return state
  const scopes = new Set(state.lostScopes)
  for (const row of inputs.slice(0, first)) scopes.add(authorityScope(row.source, row.lane))
  return {
    ...state,
    lostScopes: [...scopes].slice(-128),
    ...(scopes.size > 128 ? { lostScopesOverflow: true } : {}),
    trusted_user_inputs: inputs.slice(first),
  }
}
