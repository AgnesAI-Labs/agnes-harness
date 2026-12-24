import { readFileSync } from 'node:fs'
import { validateActionResult } from '@agnes/cua/protocol'
import { expect, it } from 'vitest'
import { createProvider } from '../src/index.js'

const vectors: { action: string; kind: string }[] = JSON.parse(
  readFileSync(new URL('./action-schema.json', import.meta.url), 'utf8'),
)

it('accepts new literal native names up to the signed request limit without granting an effect', () => {
  const catalog = createProvider().actionCatalog('trusted-build')
  const limit = `V${'2'.repeat(4095)}`
  expect(catalog.route?.('AXPress')).toBe('known')
  expect(catalog.route?.('AXSlider.AXValue.Set')).toBe('attribute')
  expect(catalog.route?.('axpress')).toBeUndefined()
  for (const action of ['VendorKey', 'AXVendorPreviewV4', 'VendorDataSet', limit]) {
    expect(catalog.route?.(action)).toBe('native')
    expect(catalog.lookup(action)).toEqual({
      type: 'object',
      properties: { argument: { not: {} } },
      required: [],
      additionalProperties: false,
    })
    expect(catalog.acceptsArgument?.(action, null)).toBe(false)
    expect(catalog.effect?.(action)).toBeUndefined()
  }
  expect(catalog.lookup(`${limit}A`)).toBeUndefined()
})

it.each([
  'AXHelp',
  'AXURL',
  'AXPlaceholderValue',
  'AXIndex',
  'AXRows',
  'AXModal',
  'AXNumberOfCharacters',
  'AXMenuBar',
  'AXMenuItemCmdChar',
  'AXMenuItemCmdModifiers',
  'AXFullScreenButton',
  'AXExpand',
  'AXCollapse',
  'AXValueSet',
  'axwindowaxpositionset',
  'AXTextAreaAXSelectedTextRangeSet',
  'Vendor\u212Aey',
  'ＡＸPress',
  'AXPre\u200bss',
])('keeps protected or confusable %s out of the generic branch', (action) => {
  const catalog = createProvider().actionCatalog('trusted-build')
  expect(catalog.lookup(action)).toBeUndefined()
  expect(catalog.acceptsArgument?.(action, true)).toBe(false)
  expect(catalog.effect?.(action)).toBeUndefined()
})

it('does not coerce a non-string key into a registered write', () => {
  const catalog = createProvider().actionCatalog('trusted-build')
  const key = ['AXTextField.AXValue.Set'] as unknown as string
  expect(catalog.lookup(key)).toBeUndefined()
  expect(catalog.acceptsArgument?.(key, 'new')).toBe(false)
  expect(catalog.effect?.(key)).toBeUndefined()
})

it('checks the requested argument against the same static schema before consulting the element', () => {
  const catalog = createProvider().actionCatalog('trusted-build')
  const accepts = (name: string, value: unknown) => catalog.acceptsArgument?.(name, value)
  expect(accepts('AXPress', null)).toBe(false)
  expect(accepts('AXUnknown', false)).toBe(false)
  expect(accepts('AXCheckBox.AXValue.Set', true)).toBe(true)
  expect(accepts('AXCheckBox.AXValue.Set', 1)).toBe(false)
  expect(accepts('AXSlider.AXValue.Set', 1.5)).toBe(true)
  expect(accepts('AXSlider.AXValue.Set', Infinity)).toBe(false)
  expect(accepts('AXTextArea.AXValue.Set', 'text')).toBe(true)
  expect(accepts('AXWindow.AXPosition.Set', { x: -1, y: 65535 })).toBe(true)
  expect(accepts('AXWindow.AXPosition.Set', { x: 0, y: 65536 })).toBe(false)
  expect(accepts('AXWindow.AXSize.Set', { width: 0, height: 1 })).toBe(false)
  const range = 'AXTextArea.AXSelectedTextRange.Set'
  expect(accepts(range, { location: 2, length: 0 })).toBe(true)
  for (const value of [
    null,
    [],
    {},
    { location: 0 },
    { location: 1.5, length: 0 },
    { location: -1, length: 1 },
    { location: 1, length: 1, extra: true },
  ])
    expect(accepts(range, value)).toBe(false)
})

it.each(vectors)(
  'looks up the exact Mac name $action as $kind without a native connection',
  ({ action, kind }) => {
    const catalog = createProvider().actionCatalog('trusted-build')
    expect(catalog).toMatchObject({ platform: 'darwin', providerBuild: 'trusted-build' })
    const value = catalog.lookup(action)
    if (kind === 'reject') {
      expect(value).toBeUndefined()
      return
    }
    const schema = validateActionResult<'getActionSchema'>(
      { method: 'getActionSchema', params: { action } },
      value,
    )
    expect(schema.required).toEqual(kind === 'none' ? [] : ['argument'])
    const arg = schema.properties.argument
    if (kind === 'none') expect(arg).toEqual({ not: {} })
    else if (kind === 'point')
      expect(arg).toEqual({
        type: 'object',
        additionalProperties: false,
        required: ['x', 'y'],
        properties: {
          x: { type: 'integer', minimum: -65535, maximum: 65535 },
          y: { type: 'integer', minimum: -65535, maximum: 65535 },
        },
      })
    else if (kind === 'size')
      expect(arg).toEqual({
        type: 'object',
        additionalProperties: false,
        required: ['width', 'height'],
        properties: {
          width: { type: 'integer', minimum: 1, maximum: 65535 },
          height: { type: 'integer', minimum: 1, maximum: 65535 },
        },
      })
    else if (kind === 'range') {
      const index = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
      expect(arg).toMatchObject({
        type: 'object',
        additionalProperties: false,
        required: ['location', 'length'],
        properties: { location: index, length: index },
      })
    } else expect(arg).toEqual({ type: kind })
    schema.required.length = 0
    schema.properties.argument = {}
    expect(catalog.lookup(action)?.properties.argument).not.toEqual({})
  },
)
