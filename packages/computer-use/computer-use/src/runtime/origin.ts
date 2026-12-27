/** Only the verified mount facts used to bind a service. No access to plugin-runtime internals. */
export interface RowOrigin {
  readonly trustTier: 'third-party' | 'builtin'
  readonly packageId: string
  readonly snapshotId: string
  readonly rowRevision?: string
  readonly mountIdentity?: string
  readonly rowId: string
  readonly exportName: string
}

export function validOrigin(origin: RowOrigin) {
  return (
    origin.trustTier === 'third-party' &&
    origin.packageId === '@agnes/computer-use' &&
    origin.rowId === 'ext:agnes.computer-use/main' &&
    origin.exportName === 'main' &&
    !!origin.rowRevision &&
    !!origin.mountIdentity &&
    !!origin.snapshotId
  )
}
