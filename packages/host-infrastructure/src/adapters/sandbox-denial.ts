/** Diagnostic evidence from a confined process. Ordinary CLI usage and launch failures stay distinct. */
export function sandboxDenial(code: number | null, stderr: string, signal?: string) {
  if (signal === 'SIGSYS') return 'sigsys'
  if (code !== null && [0, 2, 126, 127].includes(code)) return undefined
  if (/\b(?:seatbelt|sandbox-exec|landlock)\b[^\n]{0,160}\b(?:deny|denied|not permitted)/i.test(stderr))
    return 'permission' // Child stderr can describe a sandbox, but cannot attest which policy denied it.
  if (/\bEPERM\b|\boperation not permitted\b/i.test(stderr)) return 'permission'
  return undefined
}

// Piggyback on the consumer's subscription. An extra subscriber would consume buffered launch output.
export function observeSandboxDenial(handle: import('@agnes/extension-api').SandboxProcess): typeof handle {
  let tail = ''
  let evidence: string | undefined
  return {
    ...handle,
    onOutput(listener) {
      return handle.onOutput((chunk) => {
        if (chunk.stream === 'stderr' && !evidence) {
          const sample = tail + chunk.text
          evidence = sandboxDenial(1, sample)
          tail = sample.slice(-192)
        }
        listener(chunk)
      })
    },
    exited: handle.exited.then((result) => {
      const denial =
        sandboxDenial(result.code, '', result.signal) ??
        result.sandboxDenial ??
        (result.code !== null && ![0, 2, 126, 127].includes(result.code) ? evidence : undefined)
      return denial ? { ...result, sandboxDenial: denial } : result
    }),
  }
}
