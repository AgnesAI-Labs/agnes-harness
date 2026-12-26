import { randomUUID } from 'node:crypto'
import { resolve, sep } from 'node:path'
import type { NodeClient, Session } from '@agnes/sdk'
import { expect } from './fixtures.js'

type Receipt = Awaited<ReturnType<NodeClient['packages']['install']>>
export async function complete(client: NodeClient, receipt: Receipt, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await client.packages.operation.get({
      profile: 'local-dev',
      operationId: receipt.operationId,
    })
    if (result.state === 'failed' || result.state === 'cancelled' || result.state === 'rolled-back')
      throw new Error(`Package operation ${result.state}: ${JSON.stringify(result.error)}`)
    if (result.state === 'completed') return result
    await new Promise((done) => setTimeout(done, 100))
  }
  throw new Error(`Package operation timed out: ${receipt.operationId}`)
}
export async function command(client: NodeClient) {
  return { profile: 'local-dev', clientId: await client.clientId(), commandId: randomUUID() }
}
export async function install(client: NodeClient, directory: string) {
  const source = { type: 'file' as const, ref: `file:${resolve(directory).split(sep).join('/')}` }
  const { preview } = await complete(
    client,
    await client.packages.inspect({ ...(await command(client)), source }),
  )
  if (!preview?.capabilityHash) throw new Error('Inspection must return integrity and capabilities')
  expect(preview.blockers).toEqual([])
  await complete(
    client,
    await client.packages.install({
      ...(await command(client)),
      source,
      expectedIntegrity: preview.integrity,
    }),
  )
  await complete(
    client,
    await client.packages.trust({
      ...(await command(client)),
      id: preview.id,
      expectedIntegrity: preview.integrity,
      capabilityHash: preview.capabilityHash,
    }),
  )
  await complete(client, await client.packages.enable({ ...(await command(client)), id: preview.id }))
  return preview
}
/**
 * An install restarts the plugin runtime. A plugin file read meanwhile is retried only a few times,
 * and on a slow machine then answers "not found", which a page that is just opening logs as an error.
 */
export async function pluginFilesReady(client: NodeClient) {
  await expect
    .poll(
      async () => {
        const { rows } = await client.clientModules.list('local-dev')
        const files = rows.flatMap((row) => [
          ...(row.entryUrl ? [row.entryUrl] : []),
          ...(row.styleUrls ?? []),
        ])
        const reads = await Promise.all(
          files.map((path) => client.clientModules.read('local-dev', path, 'document')),
        )
        return reads.length > 0 && reads.every((read) => read.found)
      },
      { timeout: 30_000 },
    )
    .toBe(true)
}
export async function toolResult(session: Session, name: string) {
  const timeline = await session.projectUI(undefined, { surface: 'web' })
  const node = timeline.nodes.findLast((node) => node.kind === 'tool' && node.name === name)
  if (node?.kind !== 'tool' || node.resultSeq === undefined) throw new Error(`No durable result for ${name}`)
  const detail = await session.readToolDetail(node.seq, node.resultSeq)
  expect(detail.result?.isError, `${name}: ${JSON.stringify(detail.result?.content)}`).toBe(false)
  return detail.result
}
export async function prompt(session: Session, input: string) {
  const result = await session
    .prompt(input, { signal: AbortSignal.timeout(20_000) })
    .catch((error: unknown) => {
      const data = error && typeof error === 'object' && 'data' in error ? error.data : undefined
      throw new Error(`Prompt failed in session ${session.id}: ${JSON.stringify(data)}`, { cause: error })
    })
  expect(result.reason).toBe('completed')
  return result
}
// Specialist authoring tools load on demand: the model describes one before its first call.
const onDemandTools = new Set([
  'plugin_helper_guide',
  'plugin_helper_create',
  'plugin_helper_install',
  'plugin_test',
  'plugin_install_local',
  'skill_helper_create',
  'skill_helper_install',
])
/** Wraps a session's prompt so each on-demand tool is described once before a `call` uses it. */
export function describingFirst(send: (input: string) => Promise<unknown>) {
  const described = new Set<string>()
  return async (input: string) => {
    const name = /^call (\w+)/.exec(input)?.[1]
    if (name && onDemandTools.has(name) && !described.has(name)) {
      await send(`call tool_describe ${JSON.stringify({ name })}`)
      described.add(name)
    }
    await send(input)
  }
}
