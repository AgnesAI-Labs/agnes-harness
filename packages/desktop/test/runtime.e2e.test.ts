import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { startWorkbench } from '../src/runtime.mjs'

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

const port = 4182
const url = `http://127.0.0.1:${port}/`
const readyMessage = { type: 'workbench-ready', url, cloudFrameOrigin: 'https://frame.example' }
const roots: string[] = []
const children: ChildProcess[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
    }
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function workbenchFixture(script: string) {
  const root = await mkdtemp(join(tmpdir(), 'r23-'))
  roots.push(root)
  const entry = join(root, 'workbench.mjs')
  await Promise.all([
    writeFile(entry, script),
    writeFile(join(root, 'desktop-runtime.json'), JSON.stringify({ runtimeId: 'a'.repeat(64) })),
  ])
  return { entry, node: process.execPath, workspace: root, home: root }
}

async function launch(script: string, missingWorkspace = false) {
  const paths = await workbenchFixture(script)
  if (missingWorkspace) paths.workspace = join(paths.home, 'missing')
  const workbench = startWorkbench(paths, port, 'en')
  const child: ChildProcess = vi.mocked(spawn).mock.results.at(-1)?.value
  children.push(child)
  return { ...workbench, child }
}

async function within<T>(result: Promise<T>, milliseconds = 3_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Workbench lifecycle did not settle in time')), milliseconds)
  })
  try {
    return await Promise.race([result, deadline])
  } finally {
    clearTimeout(timer)
  }
}

it('cancels startup immediately when stopped before readiness', async () => {
  const { ready, ended, stop, child } = await launch('setInterval(() => {}, 1000)')
  const readyResult = within(ready)
  const stopped = stop()
  expect(stop()).toBe(stopped)
  await expect(readyResult).rejects.toThrow('The local Harness workbench startup was cancelled')
  child.kill('SIGTERM')
  await within(stopped)
  await expect(ended).resolves.toEqual({ code: null, signal: 'SIGTERM' })
})

it('lets the parent exit naturally when it waits for stop before observing readiness', async () => {
  const paths = await workbenchFixture(`process.once('disconnect', () => process.exit(0))`)
  const runtime = new URL('../src/runtime.mjs', import.meta.url)
  const source = `
    import assert from 'node:assert/strict'
    import { startWorkbench } from ${JSON.stringify(runtime.href)}
    const { ready, ended, stop } = startWorkbench(${JSON.stringify(paths)}, ${port}, 'en')
    await stop()
    await assert.rejects(ready, /startup was cancelled/)
    assert.deepEqual(await ended, { code: 0, signal: null })
  `
  const parent = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: 'ignore' })
  children.push(parent)
  await expect(within(once(parent, 'exit'))).resolves.toEqual([0, null])
})

it('finishes stopping a ready workbench as soon as it exits after IPC disconnect', async () => {
  const { ready, ended, stop, child } = await launch(`
    process.once('disconnect', () => process.exit(0))
    process.send(${JSON.stringify(readyMessage)})
  `)
  await expect(within(ready)).resolves.toEqual({ url, cloudFrameOrigin: readyMessage.cloudFrameOrigin })
  const exited = once(child, 'exit')
  const stopped = stop()
  await expect(within(exited)).resolves.toEqual([0, null])
  await within(stopped)
  await expect(ended).resolves.toEqual({ code: 0, signal: null })
})

it('observes a normal exit after readiness without a stop request', async () => {
  const { ready, ended, stop, child } = await launch(`
    process.once('message', () => process.exit(0))
    process.send(${JSON.stringify(readyMessage)})
  `)
  await within(ready)
  child.send('exit normally')
  await expect(within(ended)).resolves.toEqual({ code: 0, signal: null })
  await within(stop())
})

it('keeps readiness cancelled when a child queues a ready message during startup', async () => {
  const { ready, ended, stop, child } = await launch(`
    process.once('disconnect', () => process.exit(0))
    process.send('starting')
    process.send(${JSON.stringify(readyMessage)})
  `)
  const stopped = new Promise<void>((resolve) => child.once('message', () => resolve(stop())))
  await expect(within(ready)).rejects.toThrow('The local Harness workbench startup was cancelled')
  await within(stopped)
  await expect(ended).resolves.toEqual({ code: 0, signal: null })
})

it.each([
  [
    'reported failure',
    "process.send({ type: 'workbench-failed', message: 'Synthetic workbench failure' })",
    'Synthetic workbench failure',
    0,
  ],
  [
    'unexpected address',
    "process.send({ type: 'workbench-ready', url: 'http://127.0.0.1:8182/' })",
    'The local Harness workbench reported an unexpected address',
    0,
  ],
  ['nonzero exit', 'process.exit(12)', 'The local Harness runtime exited before startup (12)', 12],
])('rejects startup after %s and completes shutdown', async (_name, script, message, code) => {
  const { ready, ended, stop } = await launch(`
    process.once('disconnect', () => process.exit(0))
    ${script}
  `)
  await expect(within(ready)).rejects.toThrow(message)
  await within(stop())
  await expect(ended).resolves.toEqual({ code, signal: null })
})

it('preserves error.code on workbench-failed IPC messages', async () => {
  const { ready, ended, stop } = await launch(`
    process.once('disconnect', () => process.exit(0))
    process.send({
      type: 'workbench-failed',
      message: 'Desktop runtime mismatch',
      code: 'E_DESKTOP_RUNTIME_MISMATCH',
    })
  `)
  const error = await within(ready).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error & { code?: string }).message).toBe('Desktop runtime mismatch')
  expect((error as Error & { code?: string }).code).toBe('E_DESKTOP_RUNTIME_MISMATCH')
  await within(stop())
  await expect(ended).resolves.toEqual({ code: 0, signal: null })
})

it('reports a signal exit during startup', async () => {
  const { ready, ended, stop, child } = await launch('setInterval(() => {}, 1000)')
  child.kill('SIGTERM')
  await expect(within(ready)).rejects.toThrow('The local Harness runtime exited before startup (SIGTERM)')
  await expect(within(ended)).resolves.toEqual({ code: null, signal: 'SIGTERM' })
  await within(stop())
})

it('reports a refused spawn and completes shutdown', async () => {
  const { ready, ended, stop } = await launch('', true)
  await expect(within(ready)).rejects.toThrow('Could not start the local Harness runtime')
  await expect(within(ended)).resolves.toEqual({ code: expect.any(Number), signal: null })
  await within(stop())
})

it('finishes an immediate stop even when the spawn is refused', async () => {
  const { ready, ended, stop } = await launch('', true)
  await within(stop())
  await expect(ready).rejects.toThrow(/startup was cancelled|Could not start the local Harness runtime/)
  await expect(ended).resolves.toEqual({ code: expect.any(Number), signal: null })
})

it('still terminates a live workbench when a child operation emits an error', async () => {
  const { ready, ended, stop, child } = await launch(`
    setInterval(() => {}, 1000)
    process.send(${JSON.stringify(readyMessage)})
  `)
  await within(ready)
  const stopSignal = stop().then(() => child.signalCode)
  const error = once(child, 'error')
  child.send('message after disconnect')
  await expect(within(error)).resolves.toEqual([expect.objectContaining({ code: 'ERR_IPC_CHANNEL_CLOSED' })])
  await expect(within(Promise.all([ended, stopSignal]), 12_000)).resolves.toEqual([
    { code: null, signal: 'SIGKILL' },
    'SIGKILL',
  ])
}, 15_000)
