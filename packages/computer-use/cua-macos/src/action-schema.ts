import type { ActionCatalog } from '@agnes/cua'
import type { CuaResult } from '@agnes/cua/protocol'

type Schema = CuaResult<'getActionSchema'>
type Argument = Schema['properties']['argument']

type Shape = { argument: Argument; effect?: 'setValue'; accepts(value: unknown): boolean }

function pair(a: string, b: string, minimum: number, maximum: number): Shape {
  const item = { type: 'integer', minimum, maximum }
  const inRange = (n: unknown) =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= minimum && n <= maximum
  return {
    argument: {
      type: 'object',
      properties: { [a]: item, [b]: item },
      required: [a, b],
      additionalProperties: false,
    },
    accepts(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
      const fields = Object.entries(value)
      return fields.length === 2 && fields.every(([name, n]) => (name === a || name === b) && inRange(n))
    },
  }
}

// An explicit effect identifies a replacement. Availability, live value
// ranges and approval still need evidence for the original element.
const noArgument: Shape = { argument: { not: {} }, accepts: () => false }
const replacement: Shape = {
  argument: { type: 'string' },
  effect: 'setValue',
  accepts: (value) => typeof value === 'string',
}
const flag: Shape = { argument: { type: 'boolean' }, accepts: (value) => typeof value === 'boolean' }
const number: Shape = { argument: { type: 'number' }, accepts: Number.isFinite }
const range = pair('location', 'length', 0, Number.MAX_SAFE_INTEGER)
const definitions: Record<string, Shape> = {
  AXPress: noArgument,
  AXPick: noArgument,
  AXShowMenu: noArgument,
  AXIncrement: noArgument,
  AXDecrement: noArgument,
  AXConfirm: noArgument,
  AXCancel: noArgument,
  AXRaise: noArgument,
  AXZoomWindow: noArgument,
  expand: noArgument,
  collapse: noArgument,
  'AXCheckBox.AXValue.Set': flag,
  'AXSlider.AXValue.Set': number,
  'AXIncrementor.AXValue.Set': number,
  'AXTextField.AXValue.Set': replacement,
  'AXTextArea.AXValue.Set': replacement,
  'AXGroup.AXExpanded.Set': flag,
  'AXWindow.AXMinimized.Set': flag,
  'AXWindow.AXPosition.Set': pair('x', 'y', -65535, 65535),
  'AXWindow.AXSize.Set': pair('width', 'height', 1, 65535),
  'AXTextField.AXSelectedTextRange.Set': range,
  'AXTextArea.AXSelectedTextRange.Set': range,
}

// Reserve both sides of every setter, including bare attribute names.
// A spelling collision must never select the generic no-argument branch.
const protectedNames = new Set(
  `AX AXCloseButton AXZoomButton AXMinimizeButton AXDefaultButton AXCancelButton
   Press Pick ShowMenu Increment Decrement Confirm Cancel Raise ZoomWindow
   SetValue SelectText Invoke Activate Show CloseWindow MoveWindow ResizeWindow
   RestoreWindow MinimizeWindow Paste TypeText Send Submit Delete Overwrite Close
   AXClose AXActivate AXPaste AXSend AXSubmit AXDelete AXOverwrite AXCloseWindow
   AXMoveWindow AXResizeWindow AXMinimizeWindow AXRestoreWindow AXInvoke AXSelectText AXTypeText AXShow
   AXExpand AXCollapse AXFullScreenButton
   AXHelp AXURL AXPlaceholderValue AXIndex AXRows AXModal AXNumberOfCharacters
   AXMenuBar AXMenuItemCmdChar AXMenuItemCmdModifiers
   AXTitle AXDescription AXRole AXSubrole AXParent AXChildren AXWindows
   AXFocused AXFocusedWindow AXFocusedUIElement AXMain AXEnabled AXSelected
   AXSelectedText AXSelectedChildren AXSelectedRows AXSelectedColumns AXSelectedCells
   AXSelectedTextRanges AXVisibleCharacterRange AXOrientation AXSortDirection AXDisclosing
   AXFrontmost AXHidden AXElementBusy AXIdentifier AXDocument AXAllowedValues
   AXMinValue AXMaxValue AXButton AXApplication AXRow AXMenu AXMenuItem`
    .toLowerCase()
    .split(/\s+/),
)
for (const name of Object.keys(definitions)) {
  const lower = name.toLowerCase()
  if (protectedNames.has(lower)) throw Error('INVALID_ACTION_CATALOG')
  protectedNames.add(lower)
  const parts = lower.split('.')
  for (const part of parts) protectedNames.add(part)
  if (parts.length === 3) {
    // Missing separators must not turn a registered write into an action.
    protectedNames.add(parts.join(''))
    protectedNames.add(parts.slice(1).join(''))
  }
}

function shapeFor(action: string): Shape | undefined {
  // The signed Mac request reads at most 4096 UTF-8 bytes. All accepted
  // names are ASCII. Reject non-strings before property-key coercion.
  if (typeof action !== 'string' || action.length > 4096) return
  if (Object.hasOwn(definitions, action)) return definitions[action]
  if (
    !/^[A-Za-z][A-Za-z0-9]*$/.test(action) ||
    /^(?:AX)?Set/i.test(action) ||
    protectedNames.has(action.toLowerCase())
  )
    return
  return noArgument
}

function lookup(action: string): Schema | undefined {
  const shape = shapeFor(action)
  if (!shape) return
  return {
    type: 'object',
    properties: { argument: structuredClone(shape.argument) },
    required: shape === noArgument ? [] : ['argument'],
    additionalProperties: false,
  }
}

function acceptsArgument(action: string, value: unknown) {
  return shapeFor(action)?.accepts(value) === true
}

export function macActionCatalog(providerBuild: string): ActionCatalog {
  if (!providerBuild.trim()) throw Error('UNVERIFIED')
  return Object.freeze<ActionCatalog>({
    platform: 'darwin',
    providerBuild,
    ruleVersion: 'macos-ax-1',
    lookup,
    route(action: string) {
      const shape = shapeFor(action)
      if (!shape) return
      if (shape !== noArgument) return 'attribute'
      return Object.hasOwn(definitions, action) ? 'known' : 'native'
    },
    acceptsArgument,
    effect(action: string): 'setValue' | undefined {
      return shapeFor(action)?.effect
    },
  })
}
