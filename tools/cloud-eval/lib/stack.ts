// The model path of every scripted run: agh -> usage proxy (tools/rsi-eval, unchanged) -> request-id tap
// -> stub gateway. Three logs in `out`: usage.jsonl (usage proxy, one row per request, tokens, no
// headers), tap.jsonl (request ids), bill.jsonl (what the gateway billed). Runs are told apart by the
// usage proxy's run id; the tap and the bill are in request order.
import { join } from 'node:path'
import { startUsageProxy } from '../../rsi-eval/usage-proxy.js'
import { startTap } from './reqid-tap.js'
import { type Scripts, startStubGateway } from './stub-gateway.js'

export type Stack = {
  baseUrl(runId: string): string
  scripts: Scripts
  gatewayRequests(): number
  close(): Promise<void>
}

export async function startStack(out: string, scripts: Scripts, prefix = ''): Promise<Stack> {
  const stub = await startStubGateway({ billFile: join(out, `${prefix}bill.jsonl`), scripts })
  const tap = await startTap({
    upstream: `http://127.0.0.1:${stub.port}`,
    logFile: join(out, `${prefix}tap.jsonl`),
  })
  const proxy = await startUsageProxy({
    upstream: `http://127.0.0.1:${tap.port}`,
    port: 0,
    logFile: join(out, `${prefix}usage.jsonl`),
  })
  return {
    // The run id twice: the usage proxy strips the first, the tap and the gateway read the second.
    baseUrl: (runId) => `http://127.0.0.1:${proxy.port}/run/${runId}/r/${runId}/v1`,
    scripts,
    gatewayRequests: () => stub.requests(),
    close: async () => {
      await proxy.close()
      await tap.close()
      await stub.close()
    },
  }
}
