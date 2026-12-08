/**
 * capability: tool:sidebar
 *
 * 侧栏入口注册表：维护插件注册的入口集合、排序、可见性与当前激活入口，
 * 并在快照变化时通知宿主渲染层与订阅者。
 */

import type {
  SidebarEntry,
  SidebarEntryId,
  SidebarService,
  SidebarSnapshot,
} from './types.js'

const DEFAULT_ORDER = 100

export interface SidebarServiceOptions {
  onOpen?: (entry: SidebarEntry) => void
  onClose?: (entry: SidebarEntry) => void
}

function orderOf(entry: SidebarEntry): number {
  const value = entry.order
  return typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_ORDER
}

function isVisible(entry: SidebarEntry): boolean {
  if (typeof entry.visible !== 'function') return true
  try {
    return entry.visible() !== false
  } catch {
    return false
  }
}

export function createSidebarService(options: SidebarServiceOptions = {}): SidebarService {
  const entries = new Map<SidebarEntryId, SidebarEntry>()
  const listeners = new Set<(snapshot: SidebarSnapshot) => void>()
  let activeId: SidebarEntryId | undefined

  function list(): SidebarEntry[] {
    return Array.from(entries.values())
      .slice()
      .sort((left, right) => {
        const delta = orderOf(left) - orderOf(right)
        if (delta !== 0) return delta
        return String(left.id).localeCompare(String(right.id))
      })
  }

  function snapshot(): SidebarSnapshot {
    return { entries: list(), activeId }
  }

  function emit(): void {
    const current = snapshot()
    for (const listener of Array.from(listeners)) {
      try {
        listener(current)
      } catch {
        void 0
      }
    }
  }

  function assertId(id: SidebarEntryId): SidebarEntryId {
    if (typeof id !== 'string' || id.trim() === '') {
      throw new Error('tool:sidebar 入口必须提供非空 id')
    }
    return id
  }

  function activate(id: SidebarEntryId): void {
    const entry = entries.get(id)
    if (!entry || !isVisible(entry)) return
    activeId = id
    options.onOpen?.(entry)
    emit()
  }

  function register(entry: SidebarEntry): () => void {
    const id = assertId(entry.id)
    if (entries.has(id)) {
      throw new Error('tool:sidebar 入口 id 重复: ' + id)
    }
    entries.set(id, { ...entry, id })
    emit()
    return () => {
      remove(id)
    }
  }

  function update(id: SidebarEntryId, patch: Partial<Omit<SidebarEntry, 'id'>>): void {
    const current = entries.get(id)
    if (!current) {
      throw new Error('tool:sidebar 入口不存在: ' + id)
    }
    const next: SidebarEntry = { ...current, ...patch, id }
    entries.set(id, next)
    if (activeId === id && !isVisible(next)) {
      activeId = undefined
      options.onClose?.(next)
    }
    emit()
  }

  function remove(id: SidebarEntryId): void {
    const current = entries.get(id)
    if (!current) return
    entries.delete(id)
    if (activeId === id) {
      activeId = undefined
      options.onClose?.(current)
    }
    emit()
  }

  function open(id: SidebarEntryId): void {
    if (!entries.has(id)) {
      throw new Error('tool:sidebar 入口不存在: ' + id)
    }
    activate(id)
  }

  function close(): void {
    if (activeId === undefined) return
    const current = entries.get(activeId)
    activeId = undefined
    if (current) options.onClose?.(current)
    emit()
  }

  function getActive(): SidebarEntryId | undefined {
    return activeId
  }

  function subscribe(listener: (snapshot: SidebarSnapshot) => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function clear(): void {
    entries.clear()
    activeId = undefined
    emit()
  }

  return { register, update, remove, list, open, close, getActive, subscribe, clear }
}
