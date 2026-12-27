import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const panelCss = readFileSync(new URL('../public/styles/13-turn-process.css', import.meta.url), 'utf8')
const css = readFileSync(new URL('../public/styles/27-conversation-stream.css', import.meta.url), 'utf8')

function ruleBody(source: string, selector: string): string {
  const start = source.indexOf(`\n  ${selector} {`)
  expect(start, selector).toBeGreaterThan(-1)
  return source.slice(source.indexOf('{', start) + 1, source.indexOf('}', start))
}

describe('answer action row', () => {
  it('shows the footer without requiring hover', () => {
    expect(ruleBody(panelCss, '.turn-footer')).toContain('display: flex;')
    for (const source of [panelCss, css]) {
      expect(source).not.toMatch(/\.turn-footer\s*\{[^}]*opacity:\s*0/)
      expect(source).not.toMatch(/:hover\s+\.turn-footer/)
    }
  })
  it('keeps the metadata on one line and truncates long model names with an ellipsis', () => {
    const footerMetadata = ruleBody(css, '.turn-footer .turn-meta-text')
    expect(footerMetadata).toContain('flex: 1 1 0;')
    expect(footerMetadata).toContain('min-width: 0;')
    const metadata = ruleBody(css, '.turn-meta-text')
    expect(metadata).toContain('display: flex;')
    expect(metadata).toContain('white-space: nowrap;')
    expect(ruleBody(css, '.turn-meta-text > .turn-usage')).toContain('min-width: 0;')
    const facts = ruleBody(css, '.turn-meta-facts')
    expect(facts).toContain('min-width: 0;')
    expect(facts).toContain('overflow: hidden;')
    expect(facts).toContain('text-overflow: ellipsis;')
  })
  it('usage panel: no stand-alone disclosure marker, an inset body and a fixed 58px share bar', () => {
    expect(ruleBody(panelCss, '.turn-usage-grid')).toContain('display: none;')
    expect(ruleBody(panelCss, '.turn-usage[data-open="true"] .turn-usage-grid')).toContain('display: block;')
    expect(ruleBody(panelCss, '.turn-usage-panel .agh-disclosure-marker')).toContain('display: none')
    expect(ruleBody(panelCss, '.turn-usage-calls-body')).toContain('padding: 0 0.875rem')
    expect(css).toContain('.turn-process > .agh-disclosure-content[hidden]')
    expect(css).not.toContain('.turn-process > .agh-disclosure-content {')
    expect(ruleBody(panelCss, '.turn-call-share')).toContain('width: 3.625rem')
    const callSummary = ruleBody(panelCss, '.turn-call > .agh-disclosure-summary')
    expect(callSummary).toContain('display: flex')
    expect(callSummary).toContain('padding: 0.3125rem 0')
  })
})
