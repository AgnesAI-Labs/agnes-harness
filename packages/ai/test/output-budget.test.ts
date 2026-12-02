import { expect, it } from 'vitest'
import { outputBudget } from '../src/output-budget.js'
import { fakeRequest } from '../testkit/index.js'

it('caps explicitly requested output at the model maximum and honors a measured prompt', () => {
  const req = fakeRequest()
  expect(outputBudget(req, 20_000, 8_000, 1_000, 100)).toBe(1_000)
  expect(outputBudget(req, 20_000, 8_000, 1_000, 19_900)).toBe(36)
  expect(outputBudget(req, 20_000, 8_000, 1_000, 20_000)).toBe(0)
})

it('budgets inline images independently of base64 encoding size', () => {
  for (const size of [400, 655_360]) {
    const req = fakeRequest({
      messages: [
        { role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: 'A'.repeat(size) }] },
      ],
    })
    expect(outputBudget(req, 128_000, 16_384, 32_768)).toBe(16_384)
  }
})

it.each([-1, NaN, 0, 2.5, Number.MAX_SAFE_INTEGER + 1])('ignores unusable prompt counts (%s)', (count) => {
  const req = fakeRequest()
  expect(outputBudget(req, 128, 512, 512, count)).toBe(outputBudget(req, 128, 512, 512))
})
