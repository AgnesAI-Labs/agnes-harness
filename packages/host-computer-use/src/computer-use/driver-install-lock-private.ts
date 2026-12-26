import type { ComputerUseDriverLock } from './driver-lock.js'

type DriverLockRecord = Readonly<{
  version: string
  sourceTag: string
  sourceCommit: string
  archiveSha256: string
}>

export function matchesDriverLockRecord(
  value: DriverLockRecord,
  lock: ComputerUseDriverLock,
  artifact: ComputerUseDriverLock['artifacts'][number] | undefined,
): boolean {
  return (
    artifact !== undefined &&
    value.version === lock.source.tag.slice('cua-driver-rs-v'.length) &&
    value.sourceTag === lock.source.tag &&
    value.sourceCommit === lock.source.commit &&
    value.archiveSha256 === artifact.sha256
  )
}
