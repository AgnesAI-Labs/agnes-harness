// Publication evidence stays outside plugin-owned values, including replay copies.
const checks = new WeakMap<object, () => void>()
export function bindDelivery<T extends object>(value: T, check?: () => void): T {
  if (check) checks.set(value, check)
  return value
}
export function checkDelivery(value: unknown): void {
  if (!value || typeof value !== 'object') return
  checks.get(value)?.()
}

/** A scheduling runtime can copy or reorder results. The batch depends on every dispatched body. */
export function bindBatchDelivery<T extends readonly object[]>(batch: T, inputs: readonly object[] = batch) {
  const guards = new Set(
    inputs.map((item) => checks.get(item)).filter((check): check is () => void => !!check),
  )
  if (guards.size)
    bindDelivery(batch, () => {
      for (const check of guards) check()
    })
  return batch
}
