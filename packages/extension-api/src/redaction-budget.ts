/** Check before allocating the next scan/index entry. A partial scan cannot authorize a page. */
export function checkSpanBudget(entries: number, limit: number) {
  if (entries >= limit) throw new RangeError('Redaction span budget exceeded')
}
