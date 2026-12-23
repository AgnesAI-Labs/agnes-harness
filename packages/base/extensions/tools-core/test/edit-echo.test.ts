import { describe, expect, it } from 'vitest'
import { editEcho } from '../src/tools/edit-echo.js'

describe('editEcho', () => {
  it('shows numbered context around changed lines and merges adjacent windows', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
    const text = `${lines.join('\n')}\n`
    const at = text.indexOf('line 10')
    const out = editEcho(text.replace('line 10', 'edited 10'), [
      { oldText: 'line 10', newText: 'edited 10', at },
    ])
    expect(out).toContain('no need to read it again')
    expect(out).toContain('7\tline 7')
    expect(out).toContain('10\tedited 10')
    expect(out).toContain('13\tline 13')
    expect(out).not.toContain('6\tline 6')
  })

  it('bounds echo size and cuts overly long lines', () => {
    const longLine = 'x'.repeat(500)
    const out = editEcho(`${longLine}\n`, [{ oldText: 'a', newText: longLine, at: 0 }])
    expect(out).toContain('[line cut]')
    expect(out.length).toBeLessThan(600)
  })
})
