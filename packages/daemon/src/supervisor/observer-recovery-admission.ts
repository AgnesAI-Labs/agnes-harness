import type { createOtlpControl } from './observer-otlp-control.js'
import type { createOtlpRecordBudget } from './observer-otlp-progress.js'

/** Same home resource owners; this path does not select a grant, scope or Worker. */
export function admitObserverRecovery<T>(
  controls: ReturnType<typeof createOtlpControl>,
  budget: ReturnType<typeof createOtlpRecordBudget>,
  input: unknown,
  original: () => Promise<T>,
): Promise<T> {
  return controls.operation(async () => {
    const release = budget.reserve(input, 1, 8 * 16 * 1024 + 3072)
    try {
      return await original()
    } finally {
      release()
    }
  })
}
