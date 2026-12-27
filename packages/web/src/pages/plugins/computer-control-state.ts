const changed = 'agh-control-changed'

export type Permission = 'accessibility' | 'screenRecording'

export type Operation =
  | 'summary'
  | 'status'
  | 'enable'
  | 'disable'
  | 'permissions'
  | 'settings'
  | 'mode'
  | 'revoke'
  | 'animation'
  | 'systemInput'

export type State = {
  enabled: boolean
  update: boolean
  installed: boolean
  requested: boolean
  developmentHelper?: boolean
  helperGeneration?: string
  helper: boolean
  ready: boolean
  desktopPeer: 'verified' | 'mismatch' | 'unavailable'
  connection: 'verified' | 'timeout' | 'version' | 'unavailable'
  available: boolean
  permissions: Record<Permission, boolean | null>
  probeFailed: boolean
  helperUnverified: boolean
  inputIsolated: boolean
  guiding?: Permission
  animation: boolean
  systemInput?: boolean
  mode: 'app' | 'step'
  history?: { id: string; until: number }[]
  grants: { id: string; name: string; bundle: string; term: 'session' | 'persistent' }[]
  platform?: 'darwin' | 'win32' | 'linux'
}

export type ControlState = State & { checked: boolean }
export type Bridge = { settings(action: Operation, value?: string | boolean): Promise<State> }

type PackageValue = Pick<State, 'enabled' | 'update' | 'installed' | 'requested'>
type DeviceValue = Pick<
  State,
  | 'helper'
  | 'developmentHelper'
  | 'helperGeneration'
  | 'ready'
  | 'desktopPeer'
  | 'connection'
  | 'available'
  | 'permissions'
  | 'probeFailed'
  | 'helperUnverified'
  | 'inputIsolated'
  | 'guiding'
>
type PreferenceValue = Pick<State, 'systemInput' | 'animation' | 'mode' | 'history' | 'grants' | 'platform'>

export type Query<T> = Readonly<{ value: T | null; busy: boolean; error: boolean }>
export type ControlSnapshot = Readonly<{
  package: Query<PackageValue>
  device: Query<DeviceValue>
  preferences: Query<PreferenceValue>
  busy: Operation | undefined
  requested: string | undefined
  failed: Operation | undefined
  revoked: boolean
}>

const emptyQuery = <T>(): Query<T> => ({ value: null, busy: false, error: false })

const emptySnapshot: ControlSnapshot = Object.freeze({
  package: emptyQuery<PackageValue>(),
  device: emptyQuery<DeviceValue>(),
  preferences: emptyQuery<PreferenceValue>(),
  busy: undefined,
  requested: undefined,
  failed: undefined,
  revoked: false,
})

function packageOf(state: State): PackageValue {
  return {
    enabled: state.enabled === true,
    update: state.update === true,
    installed: state.installed === true,
    requested: state.requested === true,
  }
}

function preferencesOf(state: State): PreferenceValue {
  const platform =
    state.platform === 'darwin' || state.platform === 'win32' || state.platform === 'linux'
      ? state.platform
      : undefined
  return {
    animation: state.animation !== false,
    systemInput: state.systemInput === true,
    mode: state.mode === 'step' ? 'step' : 'app',
    ...(state.history ? { history: state.history } : {}),
    grants: Array.isArray(state.grants) ? state.grants : [],
    ...(platform ? { platform } : {}),
  }
}

function deviceOf(state: State): DeviceValue {
  const permissions = state.permissions ?? { accessibility: null, screenRecording: null }
  return {
    helper: state.helper === true,
    developmentHelper: state.developmentHelper === true,
    ...(/^[a-f0-9]{64}$/.test(state.helperGeneration ?? '') && { helperGeneration: state.helperGeneration }),
    ready: state.ready === true,
    desktopPeer:
      state.desktopPeer === 'verified' || state.desktopPeer === 'mismatch'
        ? state.desktopPeer
        : 'unavailable',
    connection:
      state.connection === 'verified' || state.connection === 'timeout' || state.connection === 'version'
        ? state.connection
        : 'unavailable',
    available: state.available === true,
    permissions: {
      accessibility:
        permissions.accessibility === true ? true : permissions.accessibility === false ? false : null,
      screenRecording:
        permissions.screenRecording === true ? true : permissions.screenRecording === false ? false : null,
    },
    probeFailed: state.probeFailed === true,
    helperUnverified: state.helperUnverified === true,
    inputIsolated: state.inputIsolated === true,
    ...(state.guiding === 'accessibility' || state.guiding === 'screenRecording'
      ? { guiding: state.guiding }
      : {}),
  }
}

const defaultDevice: DeviceValue = {
  helper: false,
  ready: false,
  desktopPeer: 'unavailable',
  connection: 'unavailable',
  available: false,
  permissions: { accessibility: null, screenRecording: null },
  probeFailed: false,
  helperUnverified: false,
  inputIsolated: false,
}

const defaultPreferences: PreferenceValue = { animation: true, mode: 'app', grants: [] }

export function controlStateOf(snapshot: ControlSnapshot): ControlState | undefined {
  const packageValue = snapshot.package.value
  const device = snapshot.device.value
  const preferences = snapshot.preferences.value
  if (!packageValue && !device && !preferences) return undefined
  return {
    ...(packageValue ?? { enabled: false, update: false, installed: false, requested: false }),
    ...(preferences ?? defaultPreferences),
    ...(device ?? defaultDevice),
    checked: device !== null,
  }
}

export class ControlController {
  readonly #port: Bridge
  #snapshot = emptySnapshot
  readonly #listeners = new Set<() => void>()
  #tail: Promise<void> = Promise.resolve()
  #epoch = 0

  constructor(port: Bridge) {
    this.#port = port
  }

  getSnapshot = (): ControlSnapshot => this.#snapshot
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  #publish(change: (current: ControlSnapshot) => ControlSnapshot): void {
    this.#snapshot = change(this.#snapshot)
    for (const listener of [...this.#listeners]) listener()
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(task, task)
    this.#tail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  #start(action: Operation, value?: string | boolean): void {
    this.#epoch++
    const requested = action === 'permissions' && typeof value === 'string' ? value : undefined
    this.#publish((current) => ({
      ...current,
      busy: action,
      requested,
      failed: undefined,
      revoked: false,
      package: { ...current.package, busy: true },
      preferences: { ...current.preferences, busy: true },
      device: action === 'summary' ? current.device : { ...current.device, busy: true },
    }))
  }

  #apply(state: State, scope: 'summary' | 'status'): void {
    const packageValue = packageOf(state)
    const preferences = preferencesOf(state)
    const device = scope === 'status' ? deviceOf(state) : undefined
    this.#publish((current) => ({
      ...current,
      busy: undefined,
      requested: undefined,
      package: { value: packageValue, busy: false, error: false },
      preferences: { value: preferences, busy: false, error: false },
      device: device ? { value: device, busy: false, error: false } : { ...current.device, busy: false },
    }))
  }

  #fail(action: Operation): void {
    this.#publish((current) => {
      const summary = action === 'summary'
      const status = action === 'status'
      return {
        ...current,
        busy: undefined,
        requested: undefined,
        failed: action === 'summary' || action === 'status' ? undefined : action,
        package: {
          ...current.package,
          busy: false,
          error: summary || status ? true : current.package.error,
        },
        preferences: {
          ...current.preferences,
          busy: false,
          error: summary || status ? true : current.preferences.error,
        },
        device: {
          ...current.device,
          busy: false,
          error: status ? true : current.device.error,
        },
      }
    })
  }

  async #request(action: Operation, value?: string | boolean): Promise<ControlState | undefined> {
    return this.#enqueue(async () => {
      this.#start(action, value)
      try {
        const next = await this.#port.settings(action, value)
        this.#epoch++
        this.#apply(next, action === 'summary' ? 'summary' : 'status')
        if (action === 'revoke') {
          const retained =
            next.history?.some((row) => row.id === value) || next.grants.some((row) => row.id === value)
          this.#publish((current) => ({
            ...current,
            failed: retained ? action : undefined,
            revoked: !retained,
          }))
        }
        if (action !== 'status' && action !== 'summary') window.dispatchEvent(new Event(changed))
        return controlStateOf(this.#snapshot)
      } catch {
        this.#epoch++
        this.#fail(action)
        return undefined
      }
    })
  }

  /** Read the cached package state; only the first list row with no cache asks the lightweight summary. */
  summary(): Promise<ControlState | undefined> {
    if (this.#snapshot.package.value) return Promise.resolve(controlStateOf(this.#snapshot))
    return this.#request('summary')
  }

  status(): Promise<ControlState | undefined> {
    return this.#request('status')
  }

  run(action: Operation, value?: string | boolean): Promise<ControlState | undefined> {
    if (action === 'summary') return this.summary()
    return this.#request(action, value)
  }

  /** Refresh the visible permission state while a native guide holds the action lease. */
  async poll(): Promise<void> {
    const epoch = this.#epoch
    try {
      const next = await this.#port.settings('status')
      if (epoch !== this.#epoch) return
      const packageValue = packageOf(next)
      const preferences = preferencesOf(next)
      const device = deviceOf(next)
      this.#publish((current) => ({
        ...current,
        package: { value: packageValue, busy: current.package.busy, error: false },
        preferences: { value: preferences, busy: current.preferences.busy, error: false },
        device: { value: device, busy: current.device.busy, error: false },
      }))
    } catch {
      if (epoch !== this.#epoch) return
      this.#publish((current) => ({
        ...current,
        device: { ...current.device, error: true },
      }))
    }
  }
}

const controllers = new WeakMap<Bridge, ControlController>()

export function controlController(port: Bridge): ControlController {
  let controller = controllers.get(port)
  if (!controller) {
    controller = new ControlController(port)
    controllers.set(port, controller)
  }
  return controller
}

export const emptyControlSnapshot = emptySnapshot
export function subscribeNothing(): () => void {
  return () => {}
}
