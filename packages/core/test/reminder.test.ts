import { describe, expect, it } from 'vitest'
import { asReminder, reminderBody } from '../src/request/reminder.js'

const hash = 'a'.repeat(64)
const note = (text: string) => ({ role: 'user' as const, seq: 0, content: [{ type: 'text' as const, text }] })

describe('reminder presentation of harness notes', () => {
  it('states the session facts as plain lines and leaves out the bookkeeping ones', () => {
    const stored = `[runtime context]\n${JSON.stringify({
      environment: {
        cwd: '/work/proj',
        date: '2026-12-16',
        disclosure: 'standard',
        enforcement: 'full',
        model: 'some-model',
        preset: 'lean-reminder',
        route: 'account-bench',
        sessionKey: 'agnes:local:session:1',
        slot: 'primary',
      },
    })}`
    expect(reminderBody(stored)).toBe(
      'Session context:\nworkspace: /work/proj\ndate (UTC): 2026-12-16\nmodel: some-model\nsandbox enforcement: full',
    )
  })

  it('drops the bracketed header and the item id of a live note, keeping what it says', () => {
    expect(reminderBody(`[live context ${hash}]\ncore:unattended-run\nUnattended run\nDo not ask.`)).toBe(
      'Unattended run\nDo not ask.',
    )
    expect(reminderBody('[hook context]\nBuilt-in browser is available.')).toBe(
      'Built-in browser is available.',
    )
    expect(reminderBody('Keep going: the tests still fail.')).toBe('Keep going: the tests still fail.')
  })

  it('frames a note once and leaves a note with a data block as it is', () => {
    const framed = asReminder(note('[hook context]\nline'))
    expect(framed.content).toEqual([{ type: 'text', text: '<system-reminder>\nline\n</system-reminder>' }])
    expect(asReminder(framed)).toBe(framed)
    const withData = {
      role: 'user' as const,
      seq: 3,
      content: [
        { type: 'text' as const, text: '[hook data]' },
        { type: 'text' as const, text: '<untrusted>x</untrusted>' },
      ],
    }
    expect(asReminder(withData)).toBe(withData)
  })
})
