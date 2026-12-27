// The live IPC protocol is pinned independently of the manifest file schema.
export const nativeProtocol = 2 as const

/** Issued by the trusted build, never from the plugin directory being verified. */
export type NativeManifestPin = Readonly<{
  triple: string
  manifestSha256: string
  signature: string
}>

export type Manifest = Readonly<{
  schema: 1
  product: 'AGH Computer Use'
  provider: '@agnes/cua-macos' | '@agnes/cua-windows' | '@agnes/cua-linux'
  triple: 'darwin-arm64' | 'darwin-x64' | 'win32-x64' | 'linux-arm64' | 'linux-x64'
  channel: 'debug' | 'local' | 'release'
  helperBuild: string
  releaseSequence: number
  protocol: { min: number; max: number }
  contractSha256: string
  bundle: 'helper.zip'
  entry: string
  sha256: string
  sizeBytes: number
  expandedBytes: number
  identity: { kind: 'apple' | 'authenticode' | 'linux'; id: string; publisher: string }
  capabilitySet: string
  keyId: string
}>
export type StageComputerUse = (
  out: string,
  triple: Manifest['triple'],
  channel: Manifest['channel'],
) => Promise<Manifest>
