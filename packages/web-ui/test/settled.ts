import type { Page } from '@playwright/test'

/**
 * Resolves once two consecutive animation frames find no Ant motion class in its prepare/start phase and
 * no finite animation or transition running. Infinite effects (spinners) are ignored.
 *
 * The check runs inside the page on every frame. Polled from the runner with expect.poll's
 * 100/250/500/1000ms backoff, each wait was rounded up to ~0.37s or ~0.88s whatever the motion took,
 * and the V5/V6 component specs wait like this after every tab switch, resize and spacer change.
 * Paused finite effects are not "running", so this never waits on Animation.finished.
 */
export async function settled(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const moving = () =>
          [...document.querySelectorAll('[class]')].some((node) =>
            [...node.classList].some((name) =>
              /^ant-.*-(?:appear|enter|leave)-(?:prepare|start)$/.test(name),
            ),
          ) ||
          document
            .getAnimations()
            .some(
              (animation) =>
                animation.playState === 'running' &&
                Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity),
            )
        let quietFrames = 0
        const frame = () => {
          quietFrames = moving() ? 0 : quietFrames + 1
          if (quietFrames >= 2) resolve()
          else requestAnimationFrame(frame)
        }
        frame()
      }),
  )
}
