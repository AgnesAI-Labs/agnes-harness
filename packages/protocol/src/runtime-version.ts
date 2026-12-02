import type { RuntimeUpdateCheck, RuntimeVersionSnapshot } from '../gen/ts/app-server.js'

/** Read-only executable composition port. No installation or process control capability. */
export type RuntimeVersionQueryPort = Readonly<{
  get(): RuntimeVersionSnapshot
  check(): Promise<RuntimeUpdateCheck>
}>
