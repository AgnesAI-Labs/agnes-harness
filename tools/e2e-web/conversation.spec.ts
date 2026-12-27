import { expect, test } from '@playwright/test'

const fixtureUrl = process.env.AGH_CONVERSATION_FIXTURE_URL
// The fixture mounts current production components with synthetic session/resource ports.
for (const locale of ['en', 'zh-CN'])
  for (const width of [1280, 375]) {
    test(`conversation cards (${locale}, ${width}px)`, async ({ page }) => {
      test.skip(!fixtureUrl, 'Start serve-conversation-fixture.mjs and set AGH_CONVERSATION_FIXTURE_URL.')
      if (!fixtureUrl) return
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.setViewportSize({ width, height: 900 })
      await page.goto(`${fixtureUrl}/?locale=${locale}`)
      const turnProcess = page.locator('.turn-process')
      const toggle = page.getByTestId('turn-process-toggle')
      const job = page.getByTestId('background-job-card')
      const child = page.getByTestId('child-agent-card')
      const approval = page.getByTestId('plan-approval-card')
      const expectCollapsed = async () => {
        await expect(turnProcess).toHaveAttribute('data-open', 'false')
        await expect(job).toBeVisible()
        await expect(approval).toBeVisible()
        await expect(child).toHaveCount(1)
        await expect(child).toBeHidden()
      }
      await expectCollapsed()
      await toggle.click()
      await expect(turnProcess).toHaveAttribute('data-open', 'true')
      for (const card of [job, child, approval]) await expect(card).toBeVisible()
      for (const [card, expected] of [
        [job, 'job-fixture'],
        [child, 'child-fixture'],
      ] as const) {
        await card.getByTestId('tool-detail-toggle').click()
        const detail = card.getByTestId('tool-detail-text')
        await expect(detail).toBeVisible()
        await expect(detail).toContainText(expected)
      }
      await toggle.click()
      await expectCollapsed()
      await approval
        .getByTestId('approval-action')
        .filter({ hasText: locale === 'en' ? 'Allow once' : '仅允许这次' })
        .click()
      await expect(page.getByTestId('fixture-plan-decision')).toHaveText('allow_once')
      await expect(approval).toBeHidden()
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
      await page.reload()
      await approval.locator('[data-approval-action="live:reject_once"]').click()
      await expect(page.getByTestId('fixture-plan-decision')).toHaveText('reject_once')
      expect(errors).toEqual([])
    })
  }
