/** The caller owns the submitted identity. Filtering and shortening never change the option. */
export type ModelOption = {
  route: string
  id: string
  label?: string
  name?: string
  contextWindow?: number
  disabled?: boolean
  value?: string
}

export type ModelEntry<T> = { option: T; index: number }
export type ModelGroup<T> = { key: string; label: string; entries: ModelEntry<T>[] }

/**
 * Group by provider account and filter by search terms. `index` is the position in the filtered flat list,
 * used by keyboard highlighting and `model-picker-option-N`; group headings occupy no index.
 */
export function groupModels<T extends ModelOption>(
  options: readonly T[],
  query: string,
  fallbackLabel: string,
): ModelGroup<T>[] {
  const needle = query.trim().toLowerCase()
  const groups = new Map<string, ModelGroup<T>>()
  for (const option of options) {
    const label = option.label ?? fallbackLabel
    if (
      needle &&
      ![option.name ?? '', option.id, option.route, label].some((text) => text.toLowerCase().includes(needle))
    )
      continue
    const key = JSON.stringify([option.route, label])
    const group = groups.get(key) ?? { key, label, entries: [] }
    group.entries.push({ option, index: 0 })
    groups.set(key, group)
  }
  let index = 0
  const ordered = [...groups.values()]
  for (const group of ordered) for (const entry of group.entries) entry.index = index++
  return ordered
}
