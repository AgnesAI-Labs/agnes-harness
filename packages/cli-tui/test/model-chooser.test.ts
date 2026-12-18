import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { TuiApp } from '../src/app.js'
import { ModelChooser } from '../src/model-chooser.js'

const models = [
  { route: 'r', id: 'a', reasoning: true },
  { route: 'r', id: 'b' },
]
const flush = () => new Promise((done) => setTimeout(done, 0))

function chooserWith(setModel: () => Promise<{ effectiveFromSeq: number }>) {
  const showError = vi.fn()
  const app = {
    locale: 'en',
    showError,
    session: { setModel, client: { apis: async () => ({ profile: { models } }) } },
    statusBar: { setNotice: vi.fn() },
    renderer: { requestRender: vi.fn() },
  } as unknown as TuiApp
  return {
    chooser: new ModelChooser(
      app,
      () => false,
      () => false,
    ),
    showError,
  }
}

describe('ModelChooser confirmation', () => {
  const notice = async (config?: unknown) => {
    const setNotice = vi.fn()
    const app = {
      locale: 'en',
      composerSelectionPath: undefined,
      showError: vi.fn(),
      session: { setModel: async () => ({ effectiveFromSeq: 3 }), client: { config } },
      statusBar: { setNotice },
      renderer: { requestRender: vi.fn() },
    } as unknown as TuiApp
    await new ModelChooser(
      app,
      () => false,
      () => false,
    ).choose({ route: 'account-acct-1', model: 'flash' })
    return setNotice.mock.calls[0]?.[0]
  }

  it('names the account label, and falls back to the raw route when none is known or the read fails', async () => {
    const accounts = [{ accountId: 'acct-1', label: 'DeepSeek', route: 'account-acct-1' }]
    expect(await notice({ get: async () => ({ accounts }) })).toBe('model DeepSeek / flash from seq 3')
    expect(await notice({ get: async () => ({ accounts: [] }) })).toBe(
      'model account-acct-1/flash from seq 3',
    )
    expect(await notice({ get: async () => Promise.reject(new Error('down')) })).toBe(
      'model account-acct-1/flash from seq 3',
    )
  })
})

describe('ModelChooser', () => {
  it('keeps the model it last knew when switching fails, so the next cycle starts from there', async () => {
    const { chooser, showError } = chooserWith(async () => {
      throw new Error('refused')
    })
    chooser.current = { route: 'r', id: 'a', thinking: '' }
    chooser.cycleModel(1)
    await flush()
    expect(showError).toHaveBeenCalled()
    expect(chooser.current).toEqual({ route: 'r', id: 'a', thinking: '' })
  })

  it('moves to the new model when switching works', async () => {
    const { chooser } = chooserWith(async () => ({ effectiveFromSeq: 1 }))
    chooser.current = { route: 'r', id: 'a', thinking: '' }
    chooser.cycleModel(1)
    await flush()
    expect(chooser.current).toMatchObject({ id: 'b' })
  })

  it('locks primary model changes in a fusion session without writing composer memory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fusion-chooser-lock-'))
    try {
      const memory = join(dir, 'composer-selection.json')
      const setModel = vi.fn(async () => ({ effectiveFromSeq: 1 }))
      const setNotice = vi.fn()
      const app = {
        locale: 'en',
        composerSelectionPath: memory,
        showError: vi.fn(),
        session: {
          setModel,
          capabilities: async () => ({
            preset: 'fusion-x',
            bundles: [],
            childModels: [],
          }),
          client: {
            apis: async () => ({
              profile: {
                models: [
                  { route: 'anthropic', id: 'claude-opus-4-6', reasoning: true },
                  { route: 'openai', id: 'gpt-5-mini' },
                ],
              },
            }),
          },
        },
        statusBar: { setNotice },
        renderer: { requestRender: vi.fn() },
      } as unknown as TuiApp
      const chooser = new ModelChooser(
        app,
        () => false,
        () => false,
      )
      chooser.current = { route: 'anthropic', id: 'claude-opus-4-6', thinking: 'high' }

      expect(await chooser.choose({ route: 'openai', model: 'gpt-5-mini' })).toBe(false)
      expect(setModel).not.toHaveBeenCalled()
      expect(setNotice.mock.calls[0]?.[0]).toContain('Fusion locks the primary model')
      expect(existsSync(memory)).toBe(false)

      chooser.cycleModel(1)
      await flush()
      expect(setModel).not.toHaveBeenCalled()
      expect(setNotice.mock.calls[1]?.[0]).toContain('Fusion locks the primary model')
      expect(chooser.current).toEqual({ route: 'anthropic', id: 'claude-opus-4-6', thinking: 'high' })
      expect(existsSync(memory)).toBe(false)

      expect(
        await chooser.choose({ route: 'anthropic', model: 'claude-opus-4-6', thinking: 'high' }, true),
      ).toBe(true)
      expect(setModel).toHaveBeenCalledWith({
        slot: 'primary',
        route: 'anthropic',
        model: 'claude-opus-4-6',
        thinking: 'high',
      })
      expect(existsSync(memory)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
