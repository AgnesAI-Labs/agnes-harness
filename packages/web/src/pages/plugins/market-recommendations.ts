/**
 * Featured recommendation cards for plugin and skill markets.
 * Items declaring `recommendCards` matching a card id take priority (ordered by `sort`),
 * falling back to the first two items in `categoryId`. Empty cards are omitted automatically.
 */

export type RecommendationTheme =
  | 'productivity'
  | 'content'
  | 'plugin-business'
  | 'skill-business'
  | 'creative'
  | 'fun'
  | 'education'

export type RecommendationCardConfig = Readonly<{
  id: string
  categoryId: string
  theme: RecommendationTheme
  badge: string
  titleBefore: string
  titleAccent: string
}>

export const RECOMMENDATION_ITEM_LIMIT = 2

export const PLUGIN_RECOMMENDATIONS: readonly RecommendationCardConfig[] = [
  {
    id: 'plugin-productivity',
    categoryId: 'productivity',
    theme: 'productivity',
    badge: 'market.recommend.productivity.badge',
    titleBefore: 'market.recommend.productivity.titleBefore',
    titleAccent: 'market.recommend.productivity.titleAccent',
  },
  {
    id: 'plugin-content',
    categoryId: 'content',
    theme: 'content',
    badge: 'market.recommend.content.badge',
    titleBefore: 'market.recommend.content.titleBefore',
    titleAccent: 'market.recommend.content.titleAccent',
  },
  {
    id: 'plugin-business',
    categoryId: 'business',
    theme: 'plugin-business',
    badge: 'market.recommend.pluginBusiness.badge',
    titleBefore: 'market.recommend.pluginBusiness.titleBefore',
    titleAccent: 'market.recommend.pluginBusiness.titleAccent',
  },
]

export const SKILL_RECOMMENDATIONS: readonly RecommendationCardConfig[] = [
  {
    id: 'skill-business',
    categoryId: 'business',
    theme: 'skill-business',
    badge: 'market.recommend.skillBusiness.badge',
    titleBefore: 'market.recommend.skillBusiness.titleBefore',
    titleAccent: 'market.recommend.skillBusiness.titleAccent',
  },
  {
    id: 'skill-creative',
    categoryId: 'creative',
    theme: 'creative',
    badge: 'market.recommend.creative.badge',
    titleBefore: 'market.recommend.creative.titleBefore',
    titleAccent: 'market.recommend.creative.titleAccent',
  },
  {
    id: 'skill-fun',
    categoryId: 'fun',
    theme: 'fun',
    badge: 'market.recommend.fun.badge',
    titleBefore: 'market.recommend.fun.titleBefore',
    titleAccent: 'market.recommend.fun.titleAccent',
  },
  {
    id: 'skill-education',
    categoryId: 'education',
    theme: 'education',
    badge: 'market.recommend.education.badge',
    titleBefore: 'market.recommend.education.titleBefore',
    titleAccent: 'market.recommend.education.titleAccent',
  },
]

function sortForCard<Item extends { sort?: number | undefined }>(items: readonly Item[]): readonly Item[] {
  const weight = (sort: number | undefined) =>
    sort !== undefined && Number.isInteger(sort) && sort > 0 ? sort : Number.POSITIVE_INFINITY
  return items
    .map((item, index) => ({ item, index, weight: weight(item.sort) }))
    .sort((left, right) => left.weight - right.weight || left.index - right.index)
    .map(({ item }) => item)
}

export function pickRecommendedItems<
  Item extends {
    category?: string | undefined
    sort?: number | undefined
    recommendCards?: readonly string[] | undefined
  },
>(
  items: readonly Item[],
  categoryId: string,
  cardId?: string,
  limit = RECOMMENDATION_ITEM_LIMIT,
): readonly Item[] {
  if (cardId !== undefined) {
    const declared = items.filter((item) => item.recommendCards?.includes(cardId))
    if (declared.length > 0) return sortForCard(declared).slice(0, limit)
  }
  return items.filter((item) => item.category === categoryId).slice(0, limit)
}
