import type { LaunchSpec, Platform } from './index.js'

export type * from './index.js'

/** A connection ID is issued during hello and must also match each lease. */
export type ConnectionPeer = Readonly<{
  spec: Readonly<LaunchSpec>
  connection: string
  closed: AbortSignal
  /** A cleanup failure latches until this peer exits. Never clear it on a new lease. */
  inputIsolation?: AbortSignal
}>

export type DeviceFeature =
  | 'backgroundScreenshot'
  | 'backgroundKeyboard'
  | 'backgroundPointer'
  | 'semanticClick'
  | 'semanticHover'
  | 'menuPaste'
  | 'dynamicActions'
  | 'expandedState'
  | 'statePages'
  | 'menus'
  | 'html'
  | 'heldInput'

/** Method names are supplied by the upper layer. A declaration is only an upper bound. */
export type DeviceCapabilities<M extends string = string> = Readonly<{
  capabilitySet: string
  methods: readonly M[]
  appLevelAccessibility: boolean
  keyboard: readonly ('app' | 'window')[]
  directedScroll: boolean
  systemInput: readonly M[]
  features: readonly DeviceFeature[]
}>

export type DeviceInspection<M extends string = string> =
  | Readonly<{ kind: 'diagnostics'; platform: Platform; capabilitySet: string }>
  | Readonly<{
      kind: 'execution'
      spec: Readonly<LaunchSpec>
      connection: string
      capabilityRevision: number
      /** Last revision affecting non-pixel work. Omit if changes cannot be separated. */
      nonPixelRevision?: number
      capabilities: DeviceCapabilities<M>
      permissions: Readonly<{ accessibility: boolean | null; screenRecording: boolean | null }>
      sessionLocked: boolean | null
      inputIsolated: boolean | null
      windows?: Readonly<{ integrity: boolean | null; interactiveDesktop: boolean | null }>
    }>

export interface DeviceSource<M extends string = string> {
  readonly capabilities: DeviceCapabilities<M>
  /** Replace before aborting the previous signal on a device or permission change. */
  readonly invalidated?: AbortSignal
  inspect(signal: AbortSignal): Promise<DeviceInspection<M>>
}
