import { spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'

it('handles a synchronous first read failure before and after rotating the cancellation race', () => {
  const module = new URL('../src/adapters/pi/stream-watchdog.ts', import.meta.url).href
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      '--unhandled-rejections=strict',
      '--input-type=module',
      '-e',
      `
    import { StreamAttempt } from ${JSON.stringify(module)}
    for (const count of [0, 1024]) {
      const attempt = new StreamAttempt(new AbortController().signal, 100)
      for (let i = 0; i < count; i++) await attempt.next(() => Promise.resolve(i))
      try { await attempt.next(() => { throw Error('read failed') }) }
      catch (error) { if (error.message !== 'read failed') throw error }
      finally { attempt.close({}) }
    }
  `,
    ],
    { encoding: 'utf8' },
  )
  expect(child.status, child.stderr).toBe(0)
})
