import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { administerObservability } from '../src/admin.js'
import { observabilityHome } from '../src/config.js'
import { acquireObservability } from '../src/runtime.js'
import { memoryCollector } from '../testkit/index.js'

vi.mock('node:fs/promises', async (original) => ({ ...(await original<typeof fs>()) }))

const { copyFile, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } = fs

it('saves private settings, applies them live, and probes all collector signals without session content', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agh-otlp-admin-'))
  const collector = await memoryCollector()
  vi.stubEnv('OTEL_SDK_DISABLED', undefined)
  const lease = acquireObservability(home)
  try {
    expect((await administerObservability({}, home)).health.status).toBe('disabled')
    const settings = {
      enabled: true,
      endpoint: collector.endpoint,
      redaction: 'metadata' as const,
      batchSize: 1,
      queueSize: 1,
    }
    expect((await administerObservability({ settings }, home)).health.status).toBe('idle')
    if (process.platform !== 'win32')
      expect((await stat(join(home, 'observability.json'))).mode & 0o777).toBe(0o600) // guards-allow-platform: POSIX private file mode assertion.
    expect((await administerObservability({ settings, test: true }, home)).connection).toBe('ok')
    expect(collector.requests.map((row) => row.path).sort()).toEqual([
      '/v1/logs',
      '/v1/metrics',
      '/v1/traces',
    ])
    const stored = await readFile(join(home, 'observability.json'), 'utf8')
    await administerObservability({ settings: { ...settings, enabled: false }, test: true }, home)
    expect(await readFile(join(home, 'observability.json'), 'utf8')).toBe(stored)
    collector.refuse(503)
    expect((await administerObservability({ settings, test: true }, home)).connection).toBe('failed')
    await expect(
      administerObservability(
        { settings: { ...settings, headers: { authorization: 'plaintext' } } as never },
        home,
      ),
    ).rejects.toThrow('Invalid OTLP secret refs')
    expect(await readFile(join(home, 'observability.json'), 'utf8')).not.toContain('plaintext')
    expect((await administerObservability({ settings: { enabled: false } }, home)).health.status).toBe(
      'disabled',
    )
  } finally {
    await lease.dispose()
    await collector.close()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

it.each([undefined, '/synthetic/current'])(
  'refuses retired observability home with AGH_HOME=%s',
  (AGH_HOME) => {
    expect(() => observabilityHome({ AGH_HOME, AGNES_HOME: '/synthetic/old' })).toThrow(
      /AGNES_HOME.*clean home/,
    )
  },
)

describe('live exporter polling', () => {
  const enabled = { enabled: true, endpoint: 'http://collector.invalid' }
  let home: string
  let file: string
  let poll: (cycles?: number) => Promise<void>
  const leases: ReturnType<typeof acquireObservability>[] = []

  function acquire(settings?: Parameters<typeof acquireObservability>[1]) {
    const lease = acquireObservability(home, settings)
    leases.push(lease)
    return lease
  }

  async function pauseConfigRead() {
    // Keep the old bytes in a separate file so Windows can replace the live path while the read waits.
    const snapshot = `${file}.snapshot`
    await copyFile(file, snapshot)
    let markReading!: () => void
    let resume!: () => void
    const reading = new Promise<void>((resolve) => {
      markReading = resolve
    })
    const hold = new Promise<void>((resolve) => {
      resume = resolve
    })
    const open = fs.open
    vi.spyOn(fs, 'open').mockImplementationOnce(async (_path, ...args) => {
      const handle = await open(snapshot, ...args)
      markReading()
      await hold
      return handle
    })
    const pending = poll()
    await Promise.race([
      reading,
      pending.then(() => {
        throw new Error('Poll completed before opening the configuration snapshot')
      }),
    ])
    return async () => {
      resume()
      await pending
    }
  }

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'agh-otlp-poll-'))
    file = join(home, 'observability.json')
    vi.stubEnv('OTEL_SDK_DISABLED', undefined)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}')),
    )
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const schedule = globalThis.setInterval
    const pending: Promise<void>[] = []
    vi.spyOn(globalThis, 'setInterval').mockImplementation((callback, delay, ...args) =>
      schedule(() => pending.push(Promise.resolve(callback(...args))), delay),
    )
    poll = async (cycles = 1) => {
      for (let i = 0; i < cycles; i++) {
        vi.advanceTimersByTime(1000)
        await Promise.all(pending.splice(0))
      }
    }
  })

  afterEach(async () => {
    await Promise.all(leases.splice(0).map((lease) => lease.dispose()))
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  })

  it.each(['missing', 'disabled', 'enabled'] as const)(
    'bounds 60 polls with %s configuration',
    async (state) => {
      if (state !== 'missing')
        await writeFile(file, JSON.stringify({ ...enabled, enabled: state === 'enabled' }))
      const open = vi.spyOn(fs, 'open')
      const first = acquire()
      const second = acquire()

      await poll(60)
      const opens = open.mock.calls.length
      if (state === 'enabled') expect(opens).toBe(60)
      else {
        expect(opens).toBeGreaterThan(1)
        expect(opens).toBeLessThanOrEqual(6)
      }
      expect(second.health?.().status).toBe(state === 'enabled' ? 'idle' : 'disabled')

      await first.dispose()
      await writeFile(file, JSON.stringify({ ...enabled, enabled: state !== 'enabled' }))
      await poll()
      expect(second.health?.().status).toBe(state === 'enabled' ? 'disabled' : 'idle')
      await second.dispose()
      open.mockClear()
      expect(vi.getTimerCount()).toBe(0)
      await poll(2)
      expect(open).not.toHaveBeenCalled()
    },
  )

  it('reads a same-size replacement and stops capture on the next poll after corruption', async () => {
    const off = JSON.stringify({ ...enabled, enabled: false })
    const on = `${JSON.stringify(enabled)} `
    expect(on.length).toBe(off.length)
    const mtime = 1_700_000_000
    await writeFile(file, off)
    await utimes(file, mtime, mtime)
    const lease = acquire()
    await poll(2)

    const replacement = `${file}.next`
    await writeFile(replacement, on)
    await utimes(replacement, mtime, mtime)
    await rename(replacement, file)
    await poll()
    expect(lease.health?.().status).toBe('idle')
    await writeFile(file, '!'.repeat(on.length))
    await poll()
    expect(lease.health?.().status).toBe('disabled')
    lease.queueDepth(1)
    await lease.flush()
    expect(fetch).not.toHaveBeenCalled()
    await writeFile(file, on)
    await poll()
    expect(lease.health?.().status).toBe('idle')
  })

  it('checks explicit settings and the SDK disable override on each poll', async () => {
    const first = acquire()
    await poll(2)
    const open = vi.spyOn(fs, 'open')
    await writeFile(file, JSON.stringify(enabled))
    vi.stubEnv('OTEL_SDK_DISABLED', 'true')
    await poll(3)
    expect(open).toHaveBeenCalledTimes(3)
    expect(first.health?.().status).toBe('disabled')
    vi.stubEnv('OTEL_SDK_DISABLED', '1')
    await poll()
    expect(first.health?.().status).toBe('disabled')
    vi.stubEnv('OTEL_SDK_DISABLED', undefined)
    await poll()
    expect(first.health?.().status).toBe('idle')
    const explicit = { enabled: false }
    acquire(explicit)
    expect(first.health?.().status).toBe('disabled')
    open.mockClear()
    await poll(3)
    expect(open).toHaveBeenCalledTimes(3)
    explicit.enabled = true
    await poll()
    expect(first.health?.().status).toBe('idle')
  })

  it('opens the file when metadata fails and periodically verifies an unchanged stamp', async () => {
    await writeFile(file, JSON.stringify({ enabled: false }))
    const lease = acquire()
    await poll(2)
    const open = vi.spyOn(fs, 'open')
    const lstat = vi.spyOn(fs, 'lstat').mockRejectedValueOnce(new Error('metadata unavailable'))
    await poll()
    expect(open).toHaveBeenCalledOnce()
    await poll()

    lstat.mockResolvedValue(await fs.lstat(file, { bigint: true }))
    await writeFile(file, JSON.stringify(enabled))
    await poll()
    expect(lease.health?.().status).toBe('disabled')
    await poll(15)
    expect(lease.health?.().status).toBe('idle')
  })

  it('does not associate an off read with a replacement installed during the read', async () => {
    await writeFile(file, JSON.stringify({ enabled: false }))
    const lease = acquire()
    const replacement = `${file}.next`
    await writeFile(replacement, JSON.stringify(enabled))
    const finishRead = await pauseConfigRead()
    try {
      await rename(replacement, file)
    } finally {
      await finishRead()
    }
    expect(lease.health?.().status).toBe('disabled')
    await poll()
    expect(lease.health?.().status).toBe('idle')
  })

  it.each(['save', 'dispose'] as const)('ignores an enabled read that finishes after %s', async (action) => {
    const old = acquire()
    await poll(2)
    await writeFile(file, JSON.stringify(enabled))
    const finishRead = await pauseConfigRead()
    let current = old
    try {
      if (action === 'dispose') await old.dispose()
      await administerObservability({ settings: { enabled: false } }, home)
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ enabled: false })
      if (action === 'dispose') current = acquire()
      expect(current.health?.().status).toBe('disabled')
    } finally {
      await finishRead()
    }
    expect(current.health?.().status).toBe('disabled')
    expect(old.health?.().status).toBe('disabled')
  })
})
