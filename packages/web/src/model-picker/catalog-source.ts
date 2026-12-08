import { setLocalComposerModels } from '../composer-memory.js'
import type { ModelPickerOption } from './types.js'

/** One immutable frontend/backend context. An active cloud catalog never changes another window. */
export function contributedModelCatalog(changed?: () => void, scope?: string | (() => string)) {
  const listeners = new Set<() => void>()
  const key = (model: ModelPickerOption) => JSON.stringify([model.route, model.id])
  let storageKey: string | undefined
  const backendOwned = new Set<string>()
  function readScope() {
    const id = typeof scope === 'function' ? scope() : scope
    const target = id && 'model-picker/backend/' + id
    if (storageKey === target) return
    storageKey = target
    backendOwned.clear()
    try {
      const rows = storageKey && JSON.parse(localStorage.getItem(storageKey) ?? '[]')
      if (Array.isArray(rows)) for (const id of rows) if (typeof id === 'string') backendOwned.add(id)
    } catch {
      /* Storage may be disabled. */
    }
  }

  let contributed: readonly ModelPickerOption[] | undefined
  return {
    set(models: readonly ModelPickerOption[] | undefined) {
      contributed = models === undefined ? undefined : structuredClone(models)
      changed?.()
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    active: () => contributed !== undefined,
    available(models: readonly ModelPickerOption[], selected: { route: string; id: string } | undefined) {
      if (!selected) return contributed === undefined
      const matches = (model: ModelPickerOption) => model.route === selected.route && model.id === selected.id
      return models.some(matches) && (contributed === undefined || contributed.some(matches))
    },
    visible(base: ModelPickerOption[]) {
      readScope()
      setLocalComposerModels(base)
      for (const model of base) {
        const id = key(model)
        backendOwned.add(id)
        try {
          // Each backend row has an independent monotonic key; tabs cannot overwrite another row.
          if (storageKey) localStorage.setItem(storageKey + '/' + id, '1')
        } catch {
          /* Storage is optional. */
        }
      }
      const owned = (model: ModelPickerOption) => {
        const id = key(model)
        if (model.authority === 'backend' || backendOwned.has(id)) return true
        try {
          return !!storageKey && localStorage.getItem(storageKey + '/' + id) === '1'
        } catch {
          return false
        }
      }
      if (contributed === undefined) return base
      // A UI catalog may supply only entitled IDs and labels. Keep the same backend model's
      // declared capabilities; never borrow capacity or effort levels from a different route.
      const records = new Map(base.map((model) => [JSON.stringify([model.route, model.id]), model]))
      return contributed
        .filter((model) => !owned(model) || records.has(key(model)))
        .map((model) => ({
          ...(records.get(key(model)) ?? model),
          ...(model.label ? { label: model.label } : {}),
        }))
    },
  }
}
