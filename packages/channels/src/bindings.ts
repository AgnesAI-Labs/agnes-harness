import { randomUUID } from 'node:crypto'
import type {
  ChannelAttachmentCapabilities,
  ChannelAttachmentMode,
  ChannelAttachmentVerbosity,
  ChannelAuthFirstMessage,
  OwnedStore,
} from '@agnes/extension-api'
import type { ChannelEvent, ChatTarget } from './adapter.js'
import {
  chatTargetId,
  chatTargetOf,
  mergeUntypedChat,
  type Target,
  takeUntypedChat,
} from './binding-discovery.js'
import { createBindingFirstMessages } from './binding-first-message.js'
import {
  type Binding,
  effectiveCapabilities,
  effectiveMode,
  effectiveVerbosity,
  MODE_RANK,
  parseCapabilities,
  VALID_MODES,
  VALID_VERBOSITIES,
} from './binding-options.js'
import type { Runner } from './runner/runner.js'

export { chatTargetId } from './binding-discovery.js'

const MAX_TARGETS = 64
type State = { version: number; targets: Target[]; bindings: Binding[] }

/** Stores routing metadata only. Pending transitions never resume automatically after a crash. */
export class ChannelBindings {
  private state: State
  private readonly firstMessages: ReturnType<typeof createBindingFirstMessages>
  private readonly fresh = new Set<string>()
  private readonly activatingKeys = new Set<string>()
  private queue: Promise<unknown> = Promise.resolve()
  runner?: Runner
  constructor(
    private readonly store: OwnedStore,
    private readonly key: string,
    private readonly assertCurrent: () => void,
    /** A chat target paired with a plugin service cannot also be bound to a session. */
    private readonly paired: (targetId: string) => boolean = () => false,
    /** Nor can a group chat claimed by a bundled app. */
    private readonly claimed: (chat: { chatId: string; chatType?: 'dm' | 'group' }) => boolean = () => false,
    /** Dynamic workspace policy check for explicit bindings. */
    private readonly bindingWorkspaceAllowed: (workspace: string | undefined) => boolean = () => true,
  ) {
    this.firstMessages = createBindingFirstMessages(store, key, () => this.save())
    this.state = (store.get(key) as unknown as State | undefined) ?? { version: 0, targets: [], bindings: [] }
  }

  knownAccountId(): string | undefined {
    return this.state.targets.find((target) => target.accountId && !target.provisionalAccount)?.accountId
  }

  observe(event: ChannelEvent, route: string): void {
    if (event.kind !== 'message') return
    this.assertCurrent()
    const rawChatName = (event.chat as { name?: unknown }).name
    const chatName =
      typeof rawChatName === 'string' && rawChatName.trim() ? rawChatName.trim().slice(0, 128) : undefined
    const id = chatTargetId(event.accountId, route)
    const discovered =
      event.chat.type === 'thread'
        ? undefined
        : takeUntypedChat(this.state.targets, event.accountId, event.chat.id)
    const existing = this.state.targets.find((t) => t.id === id)
    if (existing) {
      if (event.chat.type === 'dm' && existing.chatId !== event.chat.id) return
      let changed = discovered !== undefined
      let accountUpgraded = false
      if (
        !existing.accountId ||
        existing.provisionalAccount ||
        (!existing.chatType && event.chat.type !== 'thread')
      ) {
        if (!existing.accountId || existing.provisionalAccount) accountUpgraded = true
        existing.accountId = event.accountId
        delete existing.provisionalAccount
        if (event.chat.type !== 'thread') existing.chatType = event.chat.type
        changed = true
      }
      if (event.chat.type === 'dm') {
        const display = event.sender.displayName?.trim().slice(0, 128)
        if (display && existing.label === existing.chatId && existing.label !== display) {
          existing.label = display
          changed = true
        }
      } else if (chatName && existing.label !== chatName) {
        existing.label = chatName
        changed = true
      }
      if (this.mergeProvisionalDuplicates(existing)) {
        accountUpgraded = true
        changed = true
      }
      if (changed) this.save()
      this.fresh.add(id)
      this.ensureLiveTarget(existing, accountUpgraded)
      return
    }
    const provisional = this.state.targets.find(
      (t) => t.provisionalAccount && t.key === route && t.chatId === event.chat.id,
    )
    if (provisional) {
      const oldId = provisional.id
      provisional.id = id
      provisional.accountId = event.accountId
      delete provisional.provisionalAccount
      if (event.chat.type !== 'thread') provisional.chatType = event.chat.type
      if (event.chat.type === 'dm') {
        const display = event.sender.displayName?.trim().slice(0, 128)
        if (display && provisional.label === provisional.chatId) provisional.label = display
      } else if (chatName) {
        provisional.label = chatName
      }
      this.fresh.delete(oldId)
      this.fresh.add(id)
      if (!this.paired(oldId)) {
        for (const binding of this.state.bindings) {
          if (binding.targetId === oldId) binding.targetId = id
        }
      }
      this.save()
      this.ensureLiveTarget(provisional, true)
      return
    }
    if (this.state.targets.length >= MAX_TARGETS) {
      const dropIndex = this.state.targets.findIndex(
        (target) => !this.state.bindings.some((binding) => binding.targetId === target.id),
      )
      if (dropIndex < 0) return
      const [removed] = this.state.targets.splice(dropIndex, 1)
      if (removed) this.fresh.delete(removed.id)
    }
    this.fresh.add(id)
    this.state.targets.push({
      id,
      key: route,
      accountId: event.accountId,
      ...(event.chat.type !== 'thread' ? { chatType: event.chat.type } : {}),
      chatId: event.chat.id,
      ...(event.chat.threadId ? { threadId: event.chat.threadId } : {}),
      label:
        `${event.chat.type === 'dm' ? (event.sender.displayName ?? discovered?.label ?? event.sender.userId) : (chatName ?? discovered?.label ?? event.chat.id)}`.slice(
          0,
          128,
        ),
    })
    this.save()
  }

  mergeDiscoveredChats(
    accountId: string,
    chats: ReadonlyArray<{ id: string; name?: string; chatType?: 'dm' | 'group'; routeId?: string }>,
    routeFor: (chat: { id: string; type: 'dm' | 'group' }) => string,
    opts?: { provisional?: boolean },
  ): void {
    this.assertCurrent()
    let changed = false
    const upgraded = new Set<Target>()
    const confirmed = new Set<Target>()
    for (const chat of chats) {
      if (!chat.id) continue
      const chatType = chat.chatType
      if (!chatType) {
        if (mergeUntypedChat(this.state.targets, accountId, chat, opts?.provisional === true, MAX_TARGETS))
          changed = true
        continue
      }
      let route: string
      try {
        route = routeFor({ id: chat.routeId ?? chat.id, type: chatType })
      } catch {
        continue
      }
      const untyped = takeUntypedChat(this.state.targets, accountId, chat.id)
      if (untyped) changed = true
      const trimmedName = chat.name?.trim().slice(0, 128) || untyped?.label
      const nextId = !opts?.provisional && accountId ? chatTargetId(accountId, route) : undefined
      const realTarget = nextId ? this.state.targets.find((target) => target.id === nextId) : undefined
      const existing =
        realTarget ??
        this.state.targets.find(
          (target) => target.key === route && (target.provisionalAccount || !target.accountId),
        )
      if (existing) {
        if (chatType === 'dm' && existing.chatId !== chat.id) continue
        if (trimmedName && existing.label !== trimmedName) {
          existing.label = trimmedName
          changed = true
        }
        if (!existing.chatType) {
          existing.chatType = chatType
          changed = true
        }
        if (realTarget) {
          let targetUpgraded = false
          if (realTarget.provisionalAccount || !realTarget.accountId) {
            realTarget.accountId = accountId
            delete realTarget.provisionalAccount
            targetUpgraded = true
            changed = true
          }
          if (this.mergeProvisionalDuplicates(realTarget)) {
            targetUpgraded = true
            changed = true
          }
          if (targetUpgraded) upgraded.add(realTarget)
        } else if (!opts?.provisional && accountId && (existing.provisionalAccount || !existing.accountId)) {
          const oldId = existing.id
          if (nextId && oldId !== nextId) {
            existing.id = nextId
            if (this.fresh.delete(oldId)) this.fresh.add(nextId)
            if (!this.paired(oldId)) {
              for (const binding of this.state.bindings) {
                if (binding.targetId === oldId) binding.targetId = nextId
              }
            }
          }
          existing.accountId = accountId
          delete existing.provisionalAccount
          upgraded.add(existing)
          changed = true
        } else if (opts?.provisional && !existing.accountId && !existing.provisionalAccount) {
          existing.provisionalAccount = true
          changed = true
        }
        if ((existing.accountId || existing.provisionalAccount) && existing.chatType) {
          this.fresh.add(existing.id)
          confirmed.add(existing)
        }
        continue
      }
      if (this.state.targets.length >= MAX_TARGETS) continue
      const id = chatTargetId(accountId, route)
      this.state.targets.push({
        id,
        key: route,
        ...(opts?.provisional ? { provisionalAccount: true } : accountId ? { accountId } : {}),
        chatType,
        chatId: chat.id,
        label: (trimmedName || chat.id).slice(0, 128),
      })
      if ((accountId || opts?.provisional) && chatType) this.fresh.add(id)
      changed = true
    }
    if (changed) this.save()
    for (const target of upgraded) this.ensureLiveTarget(target, true)
    for (const target of confirmed) {
      if (!upgraded.has(target)) this.ensureLiveTarget(target, false)
    }
  }

  async restore(): Promise<void> {
    await this.serial(async () => {
      this.assertCurrent()
      for (const binding of this.state.bindings) {
        if (binding.state !== 'active' || this.paired(binding.targetId)) continue
        const target = this.state.targets.find((item) => item.id === binding.targetId)
        if (
          !target?.accountId ||
          target.provisionalAccount ||
          (!target.chatType && !target.threadId) ||
          chatTargetId(target.accountId, target.key) !== target.id
        )
          continue
        if (!this.bindingWorkspaceAllowed(binding.workspace)) continue
        this.fresh.add(target.id)
        if (!this.ownsRoute(binding, target) || effectiveMode(binding) === 'context-only') continue
        try {
          await this.activateTarget(target)
          await this.submitFirstMessage(binding, target)
        } catch (error) {
          this.fresh.delete(target.id)
          throw error
        }
      }
    })
  }

  async reconcileWorkspacePolicy(): Promise<void> {
    await this.serial(async () => {
      this.assertCurrent()
      let firstError: unknown
      let hasError = false
      const recordError = (error: unknown) => {
        if (!hasError) {
          firstError = error
          hasError = true
        }
      }
      for (const binding of [...this.state.bindings]) {
        if (binding.state !== 'active' || this.paired(binding.targetId)) continue
        const target = this.state.targets.find((item) => item.id === binding.targetId)
        if (!target || this.bindingWorkspaceAllowed(binding.workspace)) continue
        try {
          await this.runner?.unlink(target.key)
        } catch (error) {
          recordError(error)
        }
      }
      this.assertCurrent()
      for (const binding of [...this.state.bindings]) {
        this.assertCurrent()
        if (binding.state !== 'active' || this.paired(binding.targetId)) continue
        const target = this.state.targets.find((item) => item.id === binding.targetId)
        if (
          !target ||
          !this.ownsRoute(binding, target) ||
          !this.bindingWorkspaceAllowed(binding.workspace) ||
          (!target.chatType && !target.threadId) ||
          !(target.provisionalAccount
            ? this.fresh.has(target.id)
            : Boolean(target.accountId) && chatTargetId(target.accountId!, target.key) === target.id)
        )
          continue
        if (effectiveMode(binding) === 'context-only') {
          this.fresh.add(target.id)
          continue
        }
        if (this.runner?.cache.current(target.key)) continue
        const wasFresh = this.fresh.has(target.id)
        this.fresh.add(target.id)
        try {
          await this.activateTarget(target)
        } catch (error) {
          if (!wasFresh) this.fresh.delete(target.id)
          recordError(error)
        }
      }
      if (hasError) throw firstError
    })
  }

  resolve(
    key: string,
    accountId?: string,
    allowProvisional = false,
    directChatId?: string,
  ):
    | {
        sessionId: string
        afterSeq: number
        mode: ChannelAttachmentMode
        verbosity: ChannelAttachmentVerbosity
        workspace?: string
        deliveryEpoch?: string
      }
    | undefined {
    this.assertCurrent()
    const [binding, conflict] = this.routeBindings(key)
    if (!binding || conflict || binding.state !== 'active' || this.paired(binding.targetId)) return
    const target = this.state.targets.find((item) => item.id === binding.targetId)
    return target &&
      this.fresh.has(target.id) &&
      (directChatId === undefined || (target.chatType === 'dm' && target.chatId === directChatId)) &&
      (accountId === undefined ||
        target.accountId === accountId ||
        (allowProvisional && target.provisionalAccount)) &&
      this.bindingWorkspaceAllowed(binding.workspace)
      ? {
          sessionId: binding.sessionId,
          afterSeq: binding.afterSeq,
          mode: effectiveMode(binding),
          verbosity: effectiveVerbosity(binding),
          ...(binding.workspace !== undefined ? { workspace: binding.workspace } : {}),
          ...(binding.deliveryEpoch !== undefined ? { deliveryEpoch: binding.deliveryEpoch } : {}),
        }
      : undefined
  }

  view(sessionId: string) {
    this.assertCurrent()
    return {
      version: this.state.version,
      targets: this.state.targets.map((t) => ({
        id: t.id,
        label: t.label,
        ...(t.chatType ? { chatType: t.chatType } : {}),
        confirmed: this.fresh.has(t.id),
        unavailable:
          this.paired(t.id) ||
          this.claimed(t) ||
          this.routeBindings(t.key).some((b) => b.targetId !== t.id || b.sessionId !== sessionId),
      })),
      bindings: this.state.bindings
        .filter((b) => b.sessionId === sessionId)
        .map((b) => ({
          targetId: b.targetId,
          label: this.state.targets.find((t) => t.id === b.targetId)?.label ?? b.targetId,
          mode: effectiveMode(b),
          verbosity: effectiveVerbosity(b),
          capabilities: effectiveCapabilities(b),
          ...(b.workspace !== undefined ? { workspace: b.workspace } : {}),
          state: this.bindingState(b),
        })),
    }
  }

  activeForSession(sessionId: string) {
    this.assertCurrent()
    const out: Array<{
      targetId: string
      routeKey: string
      chatId: string
      chatLabel: string
      chatType?: 'dm' | 'group'
      accountId?: string
      threadId?: string
      mode: ChannelAttachmentMode
      capabilities: { readHistory: boolean; postMessage: boolean }
      deliveryEpoch?: string
      workspace: string | undefined
    }> = []
    for (const binding of this.state.bindings) {
      if (
        binding.sessionId !== sessionId ||
        binding.state !== 'active' ||
        this.paired(binding.targetId) ||
        !this.fresh.has(binding.targetId) ||
        !this.bindingWorkspaceAllowed(binding.workspace)
      )
        continue
      const target = this.state.targets.find((item) => item.id === binding.targetId)
      if (!target || !this.ownsRoute(binding, target)) continue
      out.push({
        targetId: binding.targetId,
        routeKey: target.key,
        chatId: target.chatId,
        chatLabel: target.label,
        ...(target.chatType ? { chatType: target.chatType } : {}),
        ...(!target.provisionalAccount && target.accountId ? { accountId: target.accountId } : {}),
        ...(target.threadId ? { threadId: target.threadId } : {}),
        mode: effectiveMode(binding),
        capabilities: effectiveCapabilities(binding),
        ...(binding.deliveryEpoch !== undefined ? { deliveryEpoch: binding.deliveryEpoch } : {}),
        workspace: binding.workspace,
      })
    }
    return out
  }

  /** Profile administration; the workbench filters session identities by authenticated read access. */
  summary(options?: { includeTargets?: boolean }) {
    this.assertCurrent()
    return {
      version: this.state.version,
      ...(options?.includeTargets
        ? {
            targets: this.state.targets.map((target) => ({
              id: target.id,
              label: target.label,
              ...(target.chatType ? { chatType: target.chatType } : {}),
              confirmed: this.fresh.has(target.id),
              unavailable: this.paired(target.id) || this.claimed(target) || this.routeReserved(target.key),
            })),
          }
        : {}),
      bindings: this.state.bindings.map((binding) => ({
        sessionId: binding.sessionId,
        targetId: binding.targetId,
        label: this.state.targets.find((target) => target.id === binding.targetId)?.label ?? binding.targetId,
        mode: effectiveMode(binding),
        verbosity: effectiveVerbosity(binding),
        capabilities: effectiveCapabilities(binding),
        ...(binding.workspace !== undefined ? { workspace: binding.workspace } : {}),
        state: this.bindingState(binding),
      })),
    }
  }

  autoBind(event: ChannelEvent, route: string, sessionId: string, workspace: string): Promise<boolean> {
    return this.serial(async () => {
      this.assertCurrent()
      if (event.kind !== 'message') return false
      if (!this.bindingWorkspaceAllowed(workspace)) return false
      this.observe(event, route)
      const id = chatTargetId(event.accountId, route)
      const target = this.state.targets.find((t) => t.id === id)
      if (!target || !this.fresh.has(target.id)) return false
      if (this.paired(target.id) || this.claimed(target)) return false
      const [existing, conflict] = this.routeBindings(target.key)
      if (existing)
        return (
          !conflict &&
          existing.targetId === target.id &&
          existing.sessionId === sessionId &&
          existing.state === 'active' &&
          effectiveMode(existing) === 'sync'
        )
      this.state.bindings.push({
        sessionId,
        targetId: target.id,
        afterSeq: 0,
        state: 'active',
        mode: 'sync',
        verbosity: 'concise',
        workspace,
        deliveryEpoch: randomUUID(),
      })
      this.save()
      return true
    })
  }

  change(
    action: 'bind' | 'unbind' | 'update',
    input: {
      targetId?: string
      mode?: ChannelAttachmentMode
      verbosity?: ChannelAttachmentVerbosity
      capabilities?: ChannelAttachmentCapabilities
      expectedVersion: number
      assertReady?(targetId: string): void
      firstMessage?: ChannelAuthFirstMessage
    },
    sessionId: string,
    workspace?: string,
  ) {
    return this.serial(async () => {
      this.assertCurrent()
      if (action !== 'unbind' && !this.bindingWorkspaceAllowed(workspace))
        throw new Error('Channel workspace differs from session')
      if (input.mode !== undefined && !VALID_MODES.has(input.mode))
        throw new Error('Invalid channel binding mode')
      if (input.verbosity !== undefined && !VALID_VERBOSITIES.has(input.verbosity))
        throw new Error('Invalid channel binding verbosity')
      const parsedCaps = parseCapabilities(input.capabilities)
      if (this.state.version !== input.expectedVersion)
        throw new Error('Channel binding changed; refresh before retrying')
      const old =
        action === 'bind'
          ? this.state.bindings.find((b) => b.sessionId === sessionId)
          : this.state.bindings.find(
              (b) => b.sessionId === sessionId && (!input.targetId || b.targetId === input.targetId),
            )
      const target =
        action === 'bind'
          ? this.state.targets.find((t) => t.id === input.targetId)
          : this.state.targets.find((t) => t.id === old?.targetId)
      if (action === 'unbind') {
        if (!old) throw new Error('Channel target unavailable')
        if (this.runner && target) {
          old.state = 'pending'
          this.save()
          await this.runner.unlink(target.key)
          this.assertCurrent()
        }
        this.state.bindings = this.state.bindings.filter((b) => b !== old)
        this.firstMessages.remove(old)
        const remainingId = target && this.routeBindings(target.key)[0]?.targetId
        const remaining = this.state.targets.find((item) => item.id === remainingId)
        if (remaining) this.ensureLiveTarget(remaining, false)
        return this.view(sessionId)
      }
      if (!target || !this.runner) throw new Error('Channel target unavailable')
      if (action === 'update') {
        if (old?.state !== 'active') throw new Error('Channel binding is not active')
        if (!this.ownsRoute(old, target)) throw new Error('Channel target route is already bound')
        const prevMode = effectiveMode(old)
        const prevVerbosity = effectiveVerbosity(old)
        const prevCaps = effectiveCapabilities(old)
        const nextMode = input.mode ?? prevMode
        const nextVerbosity = input.verbosity ?? prevVerbosity
        const nextCaps = {
          readHistory: parsedCaps?.readHistory ?? prevCaps.readHistory,
          postMessage: parsedCaps?.postMessage ?? prevCaps.postMessage,
        }
        if (
          nextMode === prevMode &&
          nextVerbosity === prevVerbosity &&
          (workspace === undefined || workspace === old.workspace)
        ) {
          old.capabilities = nextCaps
          this.save()
          return this.view(sessionId)
        }
        const escalate =
          MODE_RANK[nextMode] > MODE_RANK[prevMode] ||
          (nextMode === 'sync' && prevVerbosity === 'concise' && nextVerbosity === 'verbose')
        old.state = 'pending'
        this.save()
        await this.runner.unlink(target.key)
        this.assertCurrent()
        if (escalate) {
          old.afterSeq = await this.runner.baseline(sessionId)
          this.assertCurrent()
        }
        if (!this.bindingWorkspaceAllowed(workspace))
          throw new Error('Channel workspace differs from session')
        old.mode = nextMode
        old.verbosity = nextVerbosity
        old.capabilities = nextCaps
        if (workspace !== undefined) old.workspace = workspace
        old.deliveryEpoch = randomUUID()
        old.state = 'active'
        this.save()
        if (nextMode !== 'context-only') {
          try {
            await this.activateTarget(target)
          } catch (error) {
            old.state = 'pending'
            this.save()
            throw error
          }
        }
        return this.view(sessionId)
      }
      if (
        !this.fresh.has(target.id) ||
        this.routeBindings(target.key).some((b) => b.targetId !== target.id || b.sessionId !== sessionId)
      )
        throw new Error('Channel target has not been confirmed or is already bound')
      if (this.paired(target.id))
        throw new Error('Channel target is paired with a plugin service; unpair it first')
      if (this.claimed(target))
        throw new Error('Channel target is subscribed by a bundled app; unsubscribe it first')
      if (old && old.targetId !== target.id) throw new Error('Unbind the current target first')
      const pending: Binding = old ?? { sessionId, targetId: target.id, afterSeq: 0, state: 'pending' }
      pending.state = 'pending'
      if (!old) this.state.bindings.push(pending)
      this.save()
      await this.runner.unlink(target.key)
      this.assertCurrent()
      pending.afterSeq = await this.runner.baseline(sessionId)
      this.assertCurrent()
      if (!this.bindingWorkspaceAllowed(workspace)) {
        if (!old) {
          this.state.bindings = this.state.bindings.filter((b) => b !== pending)
          this.save()
        }
        throw new Error('Channel workspace differs from session')
      }
      pending.mode = input.mode ?? old?.mode ?? 'sync'
      pending.verbosity = input.verbosity ?? old?.verbosity ?? 'concise'
      pending.capabilities = {
        readHistory: parsedCaps?.readHistory ?? old?.capabilities?.readHistory ?? false,
        postMessage: parsedCaps?.postMessage ?? old?.capabilities?.postMessage ?? false,
      }
      if (workspace !== undefined) pending.workspace = workspace
      pending.deliveryEpoch = randomUUID()
      this.firstMessages.activate(pending, input.firstMessage)
      if (pending.mode !== 'context-only') {
        try {
          await this.activateTarget(target)
          input.assertReady?.(target.id)
        } catch (error) {
          pending.state = 'pending'
          this.save()
          throw error
        }
      }
      await this.submitFirstMessage(pending, target)
      return this.view(sessionId)
    })
  }

  /** Whether a session is bound, or being bound, to the chat target. */
  bound(targetId: string): boolean {
    return this.state.bindings.some((b) => b.targetId === targetId)
  }
  isDirectChat(targetId: string, accountId: string, chatId: string): boolean {
    const target = this.state.targets.find((item) => item.id === targetId)
    return target?.chatType === 'dm' && target.accountId === accountId && target.chatId === chatId
  }

  async retryFirstMessage(sessionId: string, targetId: string): Promise<void> {
    await this.serial(async () => {
      const binding = this.state.bindings.find(
        (item) => item.sessionId === sessionId && item.targetId === targetId && item.state === 'active',
      )
      const target = this.state.targets.find((item) => item.id === targetId)
      if (binding && target && this.ownsRoute(binding, target)) await this.submitFirstMessage(binding, target)
    })
  }
  routeReserved(key: string): boolean {
    return this.routeBindings(key).length > 0
  }
  /** Whether a session is bound, or being bound, to any target of this instance. */
  boundAny(): boolean {
    return this.state.bindings.length > 0
  }
  /** Whether a session is bound, or being bound, to any target in this chat. */
  boundChat(chatId: string): boolean {
    return this.state.bindings.some(
      (b) => this.state.targets.find((t) => t.id === b.targetId)?.chatId === chatId,
    )
  }
  /** Runs after every earlier binding change and pairing of this instance, one at a time. */
  serial<T>(work: () => Promise<T>): Promise<T> {
    const task = this.queue.catch(() => {}).then(work)
    this.queue = task
    return task
  }
  private liveChatTarget(key: string, fallback: Target): ChatTarget {
    if (!fallback.provisionalAccount && fallback.accountId && this.state.targets.includes(fallback)) {
      return chatTargetOf(fallback)
    }
    const realFresh = this.state.targets.filter(
      (item) => item.key === key && this.fresh.has(item.id) && !item.provisionalAccount && item.accountId,
    )
    const current =
      realFresh.find((item) =>
        this.state.bindings.some((b) => b.targetId === item.id && b.state === 'active'),
      ) ??
      (!this.state.targets.includes(fallback) ? realFresh[0] : undefined) ??
      fallback
    return chatTargetOf(current)
  }
  private mergeProvisionalDuplicates(realTarget: Target): boolean {
    let merged = false
    for (let i = this.state.targets.length - 1; i >= 0; i--) {
      const dup = this.state.targets[i]
      if (
        !dup ||
        dup === realTarget ||
        !(dup.provisionalAccount || !dup.accountId) ||
        dup.key !== realTarget.key
      )
        continue
      if (this.paired(dup.id)) continue
      const oldId = dup.id
      const duplicateBinding = this.state.bindings.find((binding) => binding.targetId === oldId)
      if (duplicateBinding && this.state.bindings.some((binding) => binding.targetId === realTarget.id))
        continue
      if (duplicateBinding) duplicateBinding.targetId = realTarget.id
      this.state.targets.splice(i, 1)
      this.fresh.delete(oldId)
      merged = true
    }
    return merged
  }
  private hasActiveBinding(target: Target): boolean {
    return this.state.bindings.some(
      (binding) =>
        binding.targetId === target.id &&
        this.ownsRoute(binding, target) &&
        binding.state === 'active' &&
        !this.paired(binding.targetId) &&
        effectiveMode(binding) !== 'context-only' &&
        this.bindingWorkspaceAllowed(binding.workspace),
    )
  }
  private routeBindings(key: string): Binding[] {
    const ids = new Set(this.state.targets.filter((item) => item.key === key).map((item) => item.id))
    return this.state.bindings.filter((binding) => ids.has(binding.targetId))
  }
  private ownsRoute(binding: Binding, target: Target): boolean {
    const [owner, conflict] = this.routeBindings(target.key)
    return owner === binding && !conflict
  }
  private shouldActivate(target: Target): boolean {
    if (!this.runner || !this.fresh.has(target.id)) return false
    if (this.runner.cache.current(target.key)) return false
    return this.hasActiveBinding(target)
  }
  private ensureLiveTarget(target: Target, upgraded: boolean): void {
    if (upgraded && this.fresh.has(target.id) && this.hasActiveBinding(target)) {
      this.syncLiveTarget(target)
    }
    if (!this.shouldActivate(target)) return
    const routeKey = target.key
    if (this.activatingKeys.has(routeKey)) return
    this.activatingKeys.add(routeKey)
    void this.serial(async () => {
      try {
        this.assertCurrent()
        const activeTargets = this.state.targets.filter(
          (item) => item.key === routeKey && this.fresh.has(item.id) && this.hasActiveBinding(item),
        )
        const current =
          (this.state.targets.includes(target) && this.fresh.has(target.id) && this.hasActiveBinding(target)
            ? target
            : undefined) ??
          activeTargets.find((item) => !item.provisionalAccount && item.accountId) ??
          activeTargets[0]
        if (!current) return
        if (this.runner?.cache.current(current.key)) {
          this.syncLiveTarget(current)
          return
        }
        if (!this.shouldActivate(current)) return
        await this.activateTarget(current)
      } finally {
        this.activatingKeys.delete(routeKey)
      }
    }).catch(() => undefined)
  }
  private syncLiveTarget(target: Target): void {
    this.runner?.updateTarget(target.key, chatTargetOf(target))
  }
  private async activateTarget(target: Target): Promise<void> {
    const key = target.key
    await this.runner?.activate(key, () => this.liveChatTarget(key, target))
    this.runner?.updateTarget(key, this.liveChatTarget(key, target))
  }
  private async submitFirstMessage(binding: Binding, target: Target): Promise<void> {
    if (this.bindingWorkspaceAllowed(binding.workspace))
      await this.firstMessages.submit(binding, target, this.runner)
  }
  private bindingState(binding: Binding): 'active' | 'pending' | 'waiting' {
    if (binding.state === 'pending') return 'pending'
    const target = this.state.targets.find((item) => item.id === binding.targetId)
    return target &&
      this.ownsRoute(binding, target) &&
      this.bindingWorkspaceAllowed(binding.workspace) &&
      this.fresh.has(binding.targetId)
      ? 'active'
      : 'waiting'
  }
  private save() {
    this.assertCurrent()
    this.state.version++
    this.store.set(this.key, this.state as unknown as import('@agnes/protocol').JsonValue)
  }
}
