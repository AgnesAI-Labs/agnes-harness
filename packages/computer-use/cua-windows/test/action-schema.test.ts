import { validateActionResult } from '@agnes/cua/protocol'
import { expect, it } from 'vitest'
import { createProvider, windowsActionCatalog } from '../src/index.js'

const noArgument = {
  type: 'object',
  properties: { argument: { not: {} } },
  required: [],
  additionalProperties: false,
}
const withArgument = (argument: unknown) => ({
  type: 'object',
  properties: { argument },
  required: ['argument'],
  additionalProperties: false,
})
const enumSchema = (...names: string[]) => ({
  type: 'string',
  description: `Accepted values: ${names.join(', ')} (case-sensitive).`,
})
const scrollAmount = enumSchema(
  'LargeDecrement',
  'SmallDecrement',
  'NoAmount',
  'LargeIncrement',
  'SmallIncrement',
)
const percent = {
  type: 'number',
  description: 'Scroll percentage from 0 to 100, or -1 (NoScroll) to leave the axis unchanged.',
}
const pair = (a: string, b: string, item: unknown) => ({
  type: 'object',
  properties: { [a]: item, [b]: item },
  required: [a, b],
  additionalProperties: false,
})

const definitions: Record<string, { schema: unknown; effect?: string }> = {
  'Invoke.Invoke': { schema: noArgument },
  'Toggle.Toggle': { schema: noArgument },
  'SelectionItem.Select': { schema: noArgument },
  'SelectionItem.AddToSelection': { schema: noArgument },
  'SelectionItem.RemoveFromSelection': { schema: noArgument },
  'ExpandCollapse.Expand': { schema: noArgument },
  'ExpandCollapse.Collapse': { schema: noArgument },
  'ScrollItem.ScrollIntoView': { schema: noArgument },
  'Value.SetValue': {
    schema: withArgument({ type: 'string', description: 'Text to set as the element value.' }),
    effect: 'setValue',
  },
  'RangeValue.SetValue': {
    schema: withArgument({
      type: 'number',
      description: "Value within the element's current Minimum and Maximum; must be finite.",
    }),
    effect: 'setValue',
  },
  'Scroll.Scroll': { schema: withArgument(pair('horizontalAmount', 'verticalAmount', scrollAmount)) },
  'Scroll.ScrollHorizontal': { schema: withArgument(scrollAmount) },
  'Scroll.ScrollVertical': { schema: withArgument(scrollAmount) },
  'Scroll.SetScrollPercent': {
    schema: withArgument(pair('horizontalPercent', 'verticalPercent', percent)),
  },
  'Transform.Move': {
    schema: withArgument(
      pair('x', 'y', { type: 'number', description: 'Screen coordinate in pixels; must be finite.' }),
    ),
  },
  'Transform.Resize': {
    schema: withArgument(
      pair('width', 'height', { type: 'number', description: 'Pixel dimension; must be positive.' }),
    ),
  },
  'Transform.Rotate': {
    schema: withArgument({
      type: 'number',
      description: 'Degrees; positive rotates clockwise and negative counterclockwise; must be finite.',
    }),
  },
  'Window.Close': { schema: noArgument, effect: 'closeWindow' },
  'Window.SetWindowVisualState': {
    schema: withArgument(enumSchema('Normal', 'Maximized', 'Minimized')),
  },
  'Dock.SetDockPosition': {
    schema: withArgument(enumSchema('Top', 'Left', 'Bottom', 'Right', 'Fill', 'None')),
  },
  'MultipleView.SetCurrentView': {
    schema: withArgument({ type: 'number', description: 'A 32-bit integer element view ID.' }),
  },
  'VirtualizedItem.Realize': { schema: noArgument },
  'SynchronizedInput.StartListening': {
    schema: withArgument(
      enumSchema(
        'KeyUp',
        'KeyDown',
        'MouseLeftButtonUp',
        'MouseLeftButtonDown',
        'MouseRightButtonUp',
        'MouseRightButtonDown',
      ),
    ),
  },
  'SynchronizedInput.Cancel': { schema: noArgument },
}

it('keeps an empty or blank provider build out of the trusted catalog', () => {
  expect(() => windowsActionCatalog('')).toThrow('UNVERIFIED')
  expect(() => windowsActionCatalog('  \n')).toThrow('UNVERIFIED')
})

it.each(Object.entries(definitions))(
  'looks up the exact Windows action %s without a native connection',
  (action, { schema, effect }) => {
    const provider = createProvider()
    if (!provider.actionCatalog) throw Error('missing action catalog')
    const catalog = provider.actionCatalog('trusted-build')
    expect(catalog).toMatchObject({ platform: 'win32', providerBuild: 'trusted-build' })
    expect(catalog?.route?.(action)).toBe('known')
    expect(catalog?.effect?.(action)).toBe(effect)
    const value = catalog?.lookup(action)
    expect(value).toEqual(schema)
    expect(
      validateActionResult<'getActionSchema'>({ method: 'getActionSchema', params: { action } }, value),
    ).toEqual(schema)
    const copy = catalog?.lookup(action)
    if (copy && 'argument' in copy.properties) copy.properties.argument = {}
    expect(catalog?.lookup(action)).toEqual(schema)
  },
)

it('rejects unknown, inherited and confusable action names', () => {
  const catalog = windowsActionCatalog('trusted-build')
  const limit = `A${'2'.repeat(4095)}`
  for (const action of [
    '',
    'invoke',
    'Invoke.invoke',
    'Window.Close ',
    ' Window.Close',
    'Window..Close',
    'Window.Close.More',
    'Value.SetValue.Set',
    'constructor',
    '__proto__',
    'toString',
    'ＡＩ.Invoke',
    'Invoke.Invoke​',
    limit,
  ]) {
    expect(catalog.lookup(action)).toBeUndefined()
    expect(catalog.route?.(action)).toBeUndefined()
    expect(catalog.acceptsArgument?.(action, null)).toBe(false)
    expect(catalog.effect?.(action)).toBeUndefined()
  }
  const key = ['Invoke.Invoke'] as unknown as string
  expect(catalog.lookup(key)).toBeUndefined()
  expect(catalog.acceptsArgument?.(key, null)).toBe(false)
  expect(catalog.effect?.(key)).toBeUndefined()
})

it('validates arguments with the same static rules as the native action binding', () => {
  const catalog = windowsActionCatalog('trusted-build')
  const accepts = (action: string, value: unknown) => catalog.acceptsArgument?.(action, value)
  for (const action of Object.keys(definitions)) {
    if (definitions[action]?.schema === noArgument)
      for (const value of [null, undefined, 0, '', false, {}]) expect(accepts(action, value)).toBe(false)
  }
  expect(accepts('Value.SetValue', '')).toBe(true)
  expect(accepts('Value.SetValue', 'text')).toBe(true)
  expect(accepts('Value.SetValue', 1)).toBe(false)
  expect(accepts('Value.SetValue', null)).toBe(false)

  expect(accepts('RangeValue.SetValue', 1.5)).toBe(true)
  expect(accepts('RangeValue.SetValue', -2)).toBe(true)
  for (const value of [Number.NaN, Infinity, -Infinity, '1', null])
    expect(accepts('RangeValue.SetValue', value)).toBe(false)

  expect(accepts('Scroll.Scroll', { horizontalAmount: 'NoAmount', verticalAmount: 'LargeIncrement' })).toBe(
    true,
  )
  for (const value of [
    null,
    [],
    {},
    { horizontalAmount: 'NoAmount' },
    { horizontalAmount: 'NoAmount', verticalAmount: 'largeIncrement' },
    { horizontalAmount: 'NoAmount', verticalAmount: '0' },
    { horizontalAmount: 'NoAmount', verticalAmount: 'LargeIncrement', extra: true },
  ])
    expect(accepts('Scroll.Scroll', value)).toBe(false)
  expect(accepts('Scroll.ScrollHorizontal', 'SmallDecrement')).toBe(true)
  expect(accepts('Scroll.ScrollHorizontal', 'SmallDecrement ')).toBe(false)
  expect(accepts('Scroll.ScrollVertical', 'LargeDecrement')).toBe(true)

  expect(accepts('Scroll.SetScrollPercent', { horizontalPercent: -1, verticalPercent: 42.5 })).toBe(true)
  expect(accepts('Scroll.SetScrollPercent', { horizontalPercent: 0, verticalPercent: 100 })).toBe(true)
  for (const value of [
    { horizontalPercent: -2, verticalPercent: 0 },
    { horizontalPercent: 0, verticalPercent: 100.1 },
    { horizontalPercent: Infinity, verticalPercent: 0 },
    { horizontalPercent: NaN, verticalPercent: 0 },
    { horizontalPercent: '0', verticalPercent: 0 },
    { horizontalPercent: 0 },
  ])
    expect(accepts('Scroll.SetScrollPercent', value)).toBe(false)

  expect(accepts('Transform.Move', { x: -10.5, y: 20 })).toBe(true)
  for (const value of [{ x: 0 }, { x: 0, y: 0, extra: 1 }, { x: Infinity, y: 0 }, { x: '0', y: 0 }])
    expect(accepts('Transform.Move', value)).toBe(false)

  expect(accepts('Transform.Resize', { width: 0.5, height: 2 })).toBe(true)
  for (const value of [
    { width: 0, height: 2 },
    { width: -1, height: 2 },
    { width: 2, height: Infinity },
  ])
    expect(accepts('Transform.Resize', value)).toBe(false)

  expect(accepts('Transform.Rotate', 90)).toBe(true)
  expect(accepts('Transform.Rotate', -45)).toBe(true)
  for (const value of [Infinity, Number.NaN, '90', null])
    expect(accepts('Transform.Rotate', value)).toBe(false)

  for (const state of ['Normal', 'Maximized', 'Minimized'])
    expect(accepts('Window.SetWindowVisualState', state)).toBe(true)
  for (const value of ['normal', '0', 0, null])
    expect(accepts('Window.SetWindowVisualState', value)).toBe(false)
  for (const position of ['Top', 'Left', 'Bottom', 'Right', 'Fill', 'None'])
    expect(accepts('Dock.SetDockPosition', position)).toBe(true)
  expect(accepts('Dock.SetDockPosition', 'Center')).toBe(false)

  expect(accepts('MultipleView.SetCurrentView', -2147483648)).toBe(true)
  expect(accepts('MultipleView.SetCurrentView', 2147483647)).toBe(true)
  for (const value of [2147483648, -2147483649, 1.5, '1', Infinity])
    expect(accepts('MultipleView.SetCurrentView', value)).toBe(false)

  for (const type of [
    'KeyUp',
    'KeyDown',
    'MouseLeftButtonUp',
    'MouseLeftButtonDown',
    'MouseRightButtonUp',
    'MouseRightButtonDown',
  ])
    expect(accepts('SynchronizedInput.StartListening', type)).toBe(true)
  for (const value of ['keyup', 'Key', 0, null])
    expect(accepts('SynchronizedInput.StartListening', value)).toBe(false)
})
