import type { ActionCatalog } from '@agnes/cua'
import type { CuaResult } from '@agnes/cua/protocol'

type Schema = CuaResult<'getActionSchema'>
type Argument = Schema['properties']['argument']

function pair(a: string, b: string, item: Argument): Argument {
  return {
    type: 'object',
    properties: { [a]: item, [b]: item },
    required: [a, b],
    additionalProperties: false,
  }
}

// The provider describes shapes only. Availability, live value ranges and
// effect-specific approval are checked separately at the original element.
const noArgument = { not: {} }
const text = { type: 'string' }
const flag = { type: 'boolean' }
const number = { type: 'number' }
const range = pair('location', 'length', { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const definitions: Record<string, Argument> = {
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
  'AXTextField.AXValue.Set': text,
  'AXTextArea.AXValue.Set': text,
  'AXGroup.AXExpanded.Set': flag,
  'AXWindow.AXMinimized.Set': flag,
  'AXWindow.AXPosition.Set': pair('x', 'y', { type: 'integer', minimum: -65535, maximum: 65535 }),
  'AXWindow.AXSize.Set': pair('width', 'height', { type: 'integer', minimum: 1, maximum: 65535 }),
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
  for (const part of lower.split('.')) protectedNames.add(part)
}

function lookup(action: string): Schema | undefined {
  let argument: Argument = noArgument
  if (Object.hasOwn(definitions, action)) {
    const known = definitions[action]
    if (!known) return
    argument = known
  } else if (
    !/^[A-Za-z][A-Za-z0-9]*$/.test(action) ||
    /^(?:AX)?Set/i.test(action) ||
    protectedNames.has(action.toLowerCase())
  )
    return
  return {
    type: 'object',
    properties: { argument: structuredClone(argument) },
    required: argument === noArgument ? [] : ['argument'],
    additionalProperties: false,
  }
}

export function macActionCatalog(providerBuild: string): ActionCatalog {
  if (!providerBuild.trim()) throw Error('UNVERIFIED')
  return Object.freeze({ platform: 'darwin', providerBuild, ruleVersion: 'macos-ax-1', lookup })
}
