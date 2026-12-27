import type { ActionCatalog } from '@agnes/cua'
import type { CuaResult } from '@agnes/cua/protocol'

type Schema = CuaResult<'getActionSchema'>
type Argument = Schema['properties']['argument']
type Effect = 'setValue' | 'moveWindow' | 'resizeWindow' | 'closeWindow'

type Shape = {
  argument: Argument
  takesArgument: boolean
  effect?: Effect
  accepts(value: unknown): boolean
}
type Item = { schema: Argument; accepts(value: unknown): boolean }

function text(description: string): Item {
  return {
    schema: { type: 'string', description },
    accepts: (value) => typeof value === 'string',
  }
}

function number(
  description: string,
  accept: (value: number) => boolean = (value) => Number.isFinite(value),
): Item {
  return {
    schema: { type: 'number', description },
    accepts: (value) => typeof value === 'number' && Number.isFinite(value) && accept(value),
  }
}

function enumItem(names: readonly string[]): Item {
  return {
    schema: {
      type: 'string',
      description: `Accepted values: ${names.join(', ')} (case-sensitive).`,
    },
    accepts: (value) => typeof value === 'string' && names.includes(value),
  }
}

const scrollAmount = ['LargeDecrement', 'SmallDecrement', 'NoAmount', 'LargeIncrement', 'SmallIncrement']
const windowVisualState = ['Normal', 'Maximized', 'Minimized']
const dockPosition = ['Top', 'Left', 'Bottom', 'Right', 'Fill', 'None']
const synchronizedInputType = [
  'KeyUp',
  'KeyDown',
  'MouseLeftButtonUp',
  'MouseLeftButtonDown',
  'MouseRightButtonUp',
  'MouseRightButtonDown',
]

function pair(a: string, b: string, item: Item): Shape {
  return {
    argument: {
      type: 'object',
      properties: {
        [a]: structuredClone(item.schema),
        [b]: structuredClone(item.schema),
      },
      required: [a, b],
      additionalProperties: false,
    },
    takesArgument: true,
    accepts(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
      const fields = Object.entries(value)
      return fields.length === 2 && fields.every(([name, n]) => (name === a || name === b) && item.accepts(n))
    },
  }
}

function single(item: Item, effect?: Effect): Shape {
  return effect
    ? { argument: structuredClone(item.schema), takesArgument: true, effect, accepts: item.accepts }
    : { argument: structuredClone(item.schema), takesArgument: true, accepts: item.accepts }
}

function noArgument(effect?: Effect): Shape {
  return effect
    ? { argument: { not: {} }, takesArgument: false, effect, accepts: () => false }
    : { argument: { not: {} }, takesArgument: false, accepts: () => false }
}

const percent = number(
  'Scroll percentage from 0 to 100, or -1 (NoScroll) to leave the axis unchanged.',
  (value) => value === -1 || (value >= 0 && value <= 100),
)
const positive = number('Pixel dimension; must be positive.', (value) => value > 0)
const int32 = number(
  'A 32-bit integer element view ID.',
  (value) => Number.isInteger(value) && value >= -2147483648 && value <= 2147483647,
)

const definitions: Record<string, Shape> = {
  'Invoke.Invoke': noArgument(),
  'Toggle.Toggle': noArgument(),
  'SelectionItem.Select': noArgument(),
  'SelectionItem.AddToSelection': noArgument(),
  'SelectionItem.RemoveFromSelection': noArgument(),
  'ExpandCollapse.Expand': noArgument(),
  'ExpandCollapse.Collapse': noArgument(),
  'ScrollItem.ScrollIntoView': noArgument(),
  'Value.SetValue': single(text('Text to set as the element value.'), 'setValue'),
  'RangeValue.SetValue': single(
    number("Value within the element's current Minimum and Maximum; must be finite."),
    'setValue',
  ),
  'Scroll.Scroll': pair('horizontalAmount', 'verticalAmount', enumItem(scrollAmount)),
  'Scroll.ScrollHorizontal': single(enumItem(scrollAmount)),
  'Scroll.ScrollVertical': single(enumItem(scrollAmount)),
  'Scroll.SetScrollPercent': pair('horizontalPercent', 'verticalPercent', percent),
  'Transform.Move': pair('x', 'y', number('Screen coordinate in pixels; must be finite.')),
  'Transform.Resize': pair('width', 'height', positive),
  'Transform.Rotate': single(
    number('Degrees; positive rotates clockwise and negative counterclockwise; must be finite.'),
  ),
  'Window.Close': noArgument('closeWindow'),
  'Window.SetWindowVisualState': single(enumItem(windowVisualState)),
  'Dock.SetDockPosition': single(enumItem(dockPosition)),
  'MultipleView.SetCurrentView': single(int32),
  'VirtualizedItem.Realize': noArgument(),
  'SynchronizedInput.StartListening': single(enumItem(synchronizedInputType)),
  'SynchronizedInput.Cancel': noArgument(),
}

function shapeFor(action: string): Shape | undefined {
  // The signed request reads at most 4096 UTF-8 bytes. All accepted names are ASCII.
  if (typeof action !== 'string' || action.length > 4096) return
  if (Object.hasOwn(definitions, action)) return definitions[action]
}

function lookup(action: string): Schema | undefined {
  const shape = shapeFor(action)
  if (!shape) return
  return {
    type: 'object',
    properties: { argument: structuredClone(shape.argument) },
    required: shape.takesArgument ? ['argument'] : [],
    additionalProperties: false,
  }
}

function acceptsArgument(action: string, value: unknown) {
  return shapeFor(action)?.accepts(value) === true
}

export function windowsActionCatalog(providerBuild: string): ActionCatalog {
  if (!providerBuild.trim()) throw Error('UNVERIFIED')
  return Object.freeze<ActionCatalog>({
    platform: 'win32',
    providerBuild,
    ruleVersion: 'windows-uia-1',
    lookup,
    route(action: string) {
      return shapeFor(action) ? 'known' : undefined
    },
    acceptsArgument,
    effect(action: string): Effect | undefined {
      return shapeFor(action)?.effect
    },
  })
}
