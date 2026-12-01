/** Pure category ordering and grouping shared by plugin and skill markets. */

export type CatalogCategory = Readonly<{ id: string; label: string }>

export type CatalogGroup<Item> = Readonly<{
  key: string
  label: string
  items: readonly Item[]
}>

export const UNCATEGORIZED_SECTION = 'uncategorized'
export const AGH_NATIVE_CATEGORY = 'agh-native'

const CATEGORY_PRIORITY: readonly string[] = [
  'productivity',
  'content',
  'business',
  'creative',
  'data',
  'development',
  'professional',
  'education',
  'fun',
  'lifestyle',
  AGH_NATIVE_CATEGORY,
]

export function compareCatalogCategories(left: CatalogCategory, right: CatalogCategory): number {
  const leftRank = CATEGORY_PRIORITY.indexOf(left.id)
  const rightRank = CATEGORY_PRIORITY.indexOf(right.id)
  if (leftRank !== rightRank) {
    if (leftRank === -1) return 1
    if (rightRank === -1) return -1
    return leftRank - rightRank
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

export function catalogCategories<Item>(
  rows: readonly Item[],
  categoryOf: (item: Item) => string | undefined,
  labelOf: (item: Item, id: string) => string,
): readonly CatalogCategory[] {
  const categories = new Map<string, string>()
  for (const row of rows) {
    const id = categoryOf(row)
    if (!id || categories.has(id)) continue
    categories.set(id, labelOf(row, id))
  }
  return [...categories].map(([id, label]) => ({ id, label })).sort(compareCatalogCategories)
}

export function groupCatalog<Item>(
  rows: readonly Item[],
  categories: readonly CatalogCategory[],
  categoryOf: (item: Item) => string | undefined,
  otherLabel: string,
): readonly CatalogGroup<Item>[] {
  const buckets = new Map<string, Item[]>()
  const uncategorized: Item[] = []
  for (const row of rows) {
    const id = categoryOf(row)
    if (!id) {
      uncategorized.push(row)
      continue
    }
    const bucket = buckets.get(id)
    if (bucket) bucket.push(row)
    else buckets.set(id, [row])
  }
  const groups: CatalogGroup<Item>[] = categories.flatMap((category) => {
    const items = buckets.get(category.id)
    return items?.length ? [{ key: category.id, label: category.label, items }] : []
  })
  if (uncategorized.length > 0) {
    let key = UNCATEGORIZED_SECTION
    for (let suffix = 2; buckets.has(key); suffix += 1) key = `${UNCATEGORIZED_SECTION}-${suffix}`
    groups.push({ key, label: otherLabel, items: uncategorized })
  }
  return groups
}
