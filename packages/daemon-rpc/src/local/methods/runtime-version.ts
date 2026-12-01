import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { type RuntimeVersionQueryPort, rpcError } from '@agnes/protocol'

/** Read/check methods remain local management only, never ordinary Web/relay methods. */
export function registerRuntimeVersion(
  endpoint: LocalEndpoint,
  port: RuntimeVersionQueryPort | undefined,
  localUnix: boolean,
) {
  const invoke = async (context: CallContext, run: (query: RuntimeVersionQueryPort) => unknown) => {
    if (!localUnix || context.conn.authKind !== 'local' || context.conn.credentialKind !== 'local')
      throw rpcError('CAPABILITY_DENIED')
    if (!port) throw rpcError('SEMANTIC_REJECTED', { reason: 'runtime-version-unavailable' })
    try {
      return await run(port)
    } catch (error) {
      const code = (error as { code?: unknown })?.code
      const reasons = [
        'github-timeout',
        'github-unavailable',
        'github-rate-limit',
        'github-invalid-response',
        'github-response-too-large',
      ]
      throw rpcError('SEMANTIC_REJECTED', {
        reason: typeof code === 'string' && reasons.includes(code) ? code : 'github-unavailable',
      })
    }
  }
  endpoint.register('_agnes/v1/runtime.version.get', (_input, c) => invoke(c, (q) => q.get()))
  endpoint.register('_agnes/v1/runtime.update.check', (_input, c) => invoke(c, (q) => q.check()))
}
