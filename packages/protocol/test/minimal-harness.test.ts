import { describe, expect, it } from 'vitest'
import { harnessSectionText, readHarnessSectionText } from '../src/minimal-harness.js'

describe('minimal-harness section text', () => {
  it('round-trips a header and a multi-line body', () => {
    const text = harnessSectionText({ id: 't1', status: 'exited', exit: 0 }, 'line one\nline two\n')
    expect(readHarnessSectionText(text)).toEqual({
      header: { id: 't1', status: 'exited', exit: 0 },
      body: 'line one\nline two\n',
    })
  })
  it('keeps a body that itself starts with a brace', () => {
    expect(readHarnessSectionText(harnessSectionText({ path: 'a\nb' }, '{"x":1}'))).toEqual({
      header: { path: 'a\nb' },
      body: '{"x":1}',
    })
  })
  it('refuses text whose first line is not a JSON object', () => {
    expect(readHarnessSectionText('plain text\nmore')).toBeUndefined()
    expect(readHarnessSectionText('[1]\nmore')).toBeUndefined()
    expect(readHarnessSectionText('')).toBeUndefined()
  })
})
