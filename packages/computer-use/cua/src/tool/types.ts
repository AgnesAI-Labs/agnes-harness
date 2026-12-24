import type { Static } from '@sinclair/typebox'
import type * as P from './protocol.js'

declare const handle: unique symbol
type Handle<Name extends string> = string & { readonly [handle]: Name }
export type CuaAppHandle = Handle<'CuaAppHandle'>
export type CuaSnapshotId = Handle<'CuaSnapshotId'>
export type CuaElementId = Handle<'CuaElementId'>

export type CuaRequest = Static<typeof P.Request>
export type CuaOperation = Static<typeof P.SystemInputRequest>
export type CuaParameters<M extends CuaOperation['method']> = Extract<CuaOperation, { method: M }>['params']
export type CuaNativeOperation = Static<(typeof P.NativeOnlyOperations)[number]>
export type CuaNativeResources = {
  [M in keyof typeof P.NativeResourceParameters]: Static<(typeof P.NativeResourceParameters)[M]>
}
export type CuaCapabilities = Static<typeof P.CapabilitiesResult>
export type CuaStartupCapabilities = Pick<
  CuaCapabilities,
  'platform' | 'methods' | 'appLevelAccessibility' | 'keyboard' | 'browser' | 'coordinateSpace'
> & { systemInput?: boolean }
export type CuaAppResult = Static<typeof P.AppResult>
export type CuaNativeApps = Static<typeof P.NativeAppsResult>
export type CuaApps = Static<typeof P.AppsResult>
export type CuaAppInfo = Pick<CuaApps[number], 'id' | 'identity' | 'displayName' | 'isRunning'> & {
  pid?: number | undefined
}
export type ListWindowsParams = CuaParameters<'listWindows'>
export type ListWindowsResult = Static<typeof P.WindowsResult>
export type CuaWindowInfo = ListWindowsResult[number]
export type CuaBounds = CuaWindowInfo['bounds']
export type CuaState = Static<typeof P.StateResult>
export type CuaActionNames = Static<typeof P.ActionNamesResult>
export type CuaActionSchema = Static<typeof P.ActionSchemaResult>
export type CuaActionResult = Static<typeof P.ActionResult>
export type CuaHoverResult = Static<typeof P.HoverResult>
export type CuaShowResult = Static<typeof P.ShowResult>
export type WaitParams = CuaParameters<'wait'>
export type CuaWaitResult = Static<typeof P.WaitResult>
export type HandoffParams = CuaParameters<'handoff'>
export type CuaHandoffResult = Static<typeof P.HandoffResult>
export type MoveWindowParams = CuaParameters<'moveWindow'>
export type CuaMoveWindowResult = Static<typeof P.MoveWindowResult>
export type ResizeWindowParams = CuaParameters<'resizeWindow'>
export type CuaResizeWindowResult = Static<typeof P.ResizeWindowResult>
export type MinimizeWindowParams = CuaParameters<'minimizeWindow'>
export type CuaMinimizeWindowResult = Static<typeof P.MinimizeWindowResult>
export type RestoreWindowParams = CuaParameters<'restoreWindow'>
export type CuaRestoreWindowResult = Static<typeof P.RestoreWindowResult>
export type CloseWindowParams = CuaParameters<'closeWindow'>
export type CuaCloseWindowResult = Static<typeof P.CloseWindowResult>
export type CuaNativeScreenshot = Static<typeof P.NativeScreenshotResult>
export type CuaScreenshot = Static<typeof P.ScreenshotResult>
export type CuaApplicationIcon = Static<typeof P.ApplicationIcon>

export type CuaAccessibilityOptions = Omit<CuaParameters<'getState'>, 'appHandle' | 'windowId'>
export type CuaCoordinateOptions = { relative?: boolean }
export type CuaSystemInputOptions = Pick<CuaParameters<'pressKey'>, 'useSystemInput'>
export type CuaPointerModifier = NonNullable<CuaParameters<'click'>['modifiers']>[number]
export type CuaMouseButton = NonNullable<CuaParameters<'click'>['mouseButton']>
export type CuaClickOptions = Pick<
  CuaParameters<'click'>,
  'mouseButton' | 'clickCount' | 'modifiers' | 'holdMs'
> &
  CuaCoordinateOptions &
  CuaSystemInputOptions
export type CuaDragOptions = Pick<CuaParameters<'drag'>, 'mouseButton' | 'modifiers' | 'useSystemInput'> &
  CuaCoordinateOptions
export type CuaPasteOptions = Pick<CuaParameters<'paste'>, 'format'>
export type CuaSelectTextOptions = Pick<CuaParameters<'selectText'>, 'prefix' | 'suffix' | 'selectionType'>
export type CuaScrollOptions = Pick<CuaParameters<'scroll'>, 'x' | 'y' | 'deltaLinesX' | 'deltaLinesY'> &
  CuaCoordinateOptions
