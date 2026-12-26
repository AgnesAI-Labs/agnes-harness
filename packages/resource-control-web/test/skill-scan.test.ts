import { expect, it, vi } from 'vitest'
import { isSkillScanScopeError, SkillScanController } from '../src/skill-scan.js'

it('drops a waiting scan when its scope was cleared, even if the new scope could scan', async () => {
  const controller = new SkillScanController()
  let settle!: () => void
  let read: Promise<void> | undefined = new Promise<void>((resolve) => {
    settle = resolve
  }).then(() => {
    read = undefined
  })
  const refresh = vi.fn(async () => ({ operationId: 'scan-1' }) as never)
  const scanning = controller
    .run({
      allowed: () => true,
      reading: () => read,
      refresh,
      track: async () => true,
      completed() {},
      cancelled: () => false,
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    )
  // Another workspace was selected; it is already loaded when the old read settles.
  controller.clear()
  settle()
  expect(isSkillScanScopeError(await scanning)).toBe(true)
  expect(refresh).not.toHaveBeenCalled()
})
