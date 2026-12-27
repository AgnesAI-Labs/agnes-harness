import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { Animator, animatorExecutable } from '../../src/runtime/animator.js'

class FakeChild extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  kill = vi.fn()
}

describe('host animator process', () => {
  it('starts lazily, answers matching instructions and restarts after exit', async () => {
    const children: FakeChild[] = []
    const report = vi.fn()
    const animator = new Animator({
      executable: '/fake/agh-cua-animator',
      spawn: () => {
        const child = new FakeChild()
        children.push(child)
        return child as unknown as ChildProcessWithoutNullStreams
      },
      report,
    })
    expect(children).toHaveLength(0)
    const first = animator.request({ method: 'light', owner: 'turn', window: '7' })
    expect(children).toHaveLength(1)
    const firstChild = children[0]
    if (!firstChild) throw Error('missing animator process')
    const line = await new Promise<string>((resolve) =>
      firstChild.stdin.once('data', (chunk: Buffer) => resolve(chunk.toString())),
    )
    expect(JSON.parse(line)).toEqual({ id: 1, method: 'light', owner: 'turn', window: '7' })
    firstChild.stdout.write('{"id":1}\n')
    await expect(first).resolves.toBeUndefined()

    const pending = animator.request({ method: 'clear', owner: 'turn' })
    const line2 = await new Promise<string>((resolve) =>
      firstChild.stdin.once('data', (chunk: Buffer) => resolve(chunk.toString())),
    )
    expect(JSON.parse(line2)).toMatchObject({ id: 2, method: 'clear' })
    firstChild.emit('exit', 1, null)
    await expect(pending).rejects.toThrow('CUA_ANIMATOR_EXITED')
    expect(report).toHaveBeenCalled()
    expect(animator.running).toBe(false)

    // Clearing a stopped animator does not start a new process.
    await expect(animator.request({ method: 'clearAll' })).resolves.toBeUndefined()
    expect(children).toHaveLength(1)
    const next = animator.request({ method: 'light', owner: 'turn', window: '7' })
    expect(children).toHaveLength(2)
    const secondChild = children[1]
    if (!secondChild) throw Error('missing replacement animator process')
    const line3 = await new Promise<string>((resolve) =>
      secondChild.stdin.once('data', (chunk: Buffer) => resolve(chunk.toString())),
    )
    expect(JSON.parse(line3)).toMatchObject({ id: 3, method: 'light', owner: 'turn', window: '7' })
    secondChild.stdout.write('{"id":3}\n')
    await expect(next).resolves.toBeUndefined()
    await animator.dispose()
    expect(secondChild.kill).toHaveBeenCalled()
  })

  it('does nothing when no animator binary is present', async () => {
    const report = vi.fn()
    const animator = new Animator({ executable: undefined, report })
    await expect(animator.request({ method: 'clearAll' })).resolves.toBeUndefined()
    expect(report).not.toHaveBeenCalled()
    expect(animatorExecutable('linux', 'x64')).toBeUndefined()
  })

  it('rejects pending instructions when the animator exits before answering', async () => {
    const report = vi.fn()
    const child = new FakeChild()
    const animator = new Animator({
      executable: '/fake/agh-cua-animator',
      spawn: () => child as unknown as ChildProcessWithoutNullStreams,
      report,
    })
    const pending = animator.request({ method: 'light', owner: 'turn', window: '7' })
    child.emit('error', new Error('spawn failed'))
    await expect(pending).rejects.toThrow('CUA_ANIMATOR_EXITED')
    expect(animator.running).toBe(false)
  })
})
