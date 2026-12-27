import { beforeEach, expect, it, vi } from 'vitest'
import { readCatalog } from '../src/catalog.js'

const transport = vi.hoisted(() => ({ run: vi.fn() }))
beforeEach(() => {
  transport.run.mockReset()
})
vi.mock('node:child_process', () => ({
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: transport.run }),
  spawnSync: vi.fn(),
}))

const running = {
  name: 'Editor',
  bundle: 'org.example.editor',
  binding: '1'.repeat(64),
  identity: 'a'.repeat(64),
  strong: true,
  running: true,
}
const installed = {
  ...running,
  binding: '2'.repeat(64),
  identity: 'b'.repeat(64),
  running: false,
}

function respond(rows: unknown) {
  const stdin = { on: vi.fn().mockReturnThis(), end: vi.fn() }
  transport.run.mockReturnValueOnce(
    Object.assign(Promise.resolve({ stdout: JSON.stringify(rows) }), { child: { stdin } }),
  )
  return stdin
}

it('uses the discovery method to distinguish installed applications from the running list', async () => {
  const signal = new AbortController().signal
  const rows = [installed, running]
  for (const query of [null, '']) {
    const stdin = respond(rows)
    await expect(readCatalog('/fake', 'socket', 'findApps', signal, query)).resolves.toEqual(rows)
    expect(transport.run).toHaveBeenLastCalledWith(
      expect.any(String),
      ['--desktop-catalog', 'socket', 'findApps'],
      expect.objectContaining({ signal, timeout: 15000, maxBuffer: 4 * 1024 * 1024 }),
    )
    expect(stdin.end).toHaveBeenCalledWith('')
  }
  respond(rows)
  await expect(readCatalog('/fake', 'socket', 'listApps', signal)).resolves.toEqual([running])
})

it('keeps terms off argv and rejects invalid queries or a cancelled read before starting it', async () => {
  const signal = new AbortController().signal
  const term = `${'编辑器'.repeat(455)}x`
  const stdin = respond([])
  await readCatalog('/fake', 'socket', 'findApps', signal, term)
  expect(transport.run).toHaveBeenLastCalledWith(
    expect.any(String),
    ['--desktop-catalog', 'socket', 'findApps'],
    expect.anything(),
  )
  expect(stdin.end).toHaveBeenCalledWith(term)
  transport.run.mockClear()
  respond([])
  for (const query of [' \t ', `${term}x`]) {
    await expect(readCatalog('/fake', 'socket', 'findApps', signal, query)).rejects.toThrow('INVALID_REQUEST')
  }
  await expect(readCatalog('/fake', 'socket', 'findApps', signal)).rejects.toThrow('INVALID_REQUEST')
  await expect(readCatalog('/fake', 'socket', 'listApps', signal, 'Editor')).rejects.toThrow(
    'INVALID_REQUEST',
  )
  await expect(readCatalog('/fake', 'socket', 'findApps', AbortSignal.abort(), '')).rejects.toMatchObject({
    name: 'AbortError',
  })
  expect(transport.run).not.toHaveBeenCalled()
})

it('refuses a malformed process snapshot without exposing the raw response', async () => {
  respond([running, { ...installed, running: 'false' }])
  await expect(readCatalog('/fake', 'socket', 'listApps', new AbortController().signal)).rejects.toThrow(
    'CATALOG_UNAVAILABLE',
  )
})
