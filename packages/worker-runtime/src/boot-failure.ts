import { publicErrorContract, publicErrorReason } from '@agnes/protocol'

/** Closed boot refusals are generated from the public error contract; no extension prose crosses IPC. */
export function workerBootFailureCode(value: unknown): string | undefined {
  return typeof value === 'string' && publicErrorContract(value)?.boot ? value : undefined
}

/**
 * Startup reports a selected provider it cannot use as E_SEAM_INIT with the provider cause. The boot
 * refusal names that cause, so a session sees the public provider refusal, not an internal failure.
 */
const PROVIDER_CAUSES: Readonly<Record<string, string>> = {
  'provider-unknown': 'E_PROVIDER_UNKNOWN',
  'provider-incompatible': 'E_PROVIDER_INCOMPATIBLE',
}

/** The closed code and declared reason a failed worker start reports, if it has a public one. */
export function workerBootRefusal(error: unknown): { code: string; reason?: string } | undefined {
  const code = workerBootFailureCode(
    error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined,
  )
  if (!code) return
  const reason = publicErrorReason(error)
  const cause = code === 'E_SEAM_INIT' && reason ? PROVIDER_CAUSES[reason] : undefined
  return cause ? { code: cause } : { code, ...(reason ? { reason } : {}) }
}

/** The executable waits for IPC delivery before exiting; custom embedders need no IPC channel. */
export async function reportWorkerBootFailure(error: unknown): Promise<void> {
  const refusal = workerBootRefusal(error)
  if (!refusal || !process.send || !process.connected) return
  await new Promise<void>((resolve) => {
    try {
      process.send?.({ kind: 'worker-boot-failure', ...refusal }, () => resolve())
    } catch {
      resolve()
    }
  })
}
