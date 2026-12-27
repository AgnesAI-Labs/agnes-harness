import type { Metafile, OutputFile } from 'esbuild'

export function checkComputerUseGraph(platform: NodeJS.Platform, graph: Metafile): void
export function buildComputerUseBackend(
  platform: NodeJS.Platform,
): Promise<{ entry: OutputFile; metafile: Metafile }>
export function buildComputerUsePayload(options?: { buildClient?: boolean }): Promise<void>
