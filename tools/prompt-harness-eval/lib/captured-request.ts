import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface CapturedModelRequest {
  createdAt: string
  model: string
  systemText: string
  systemBytes: number
  sections: Array<{ id: string; order: number; source?: string; bytes: number; text: string }>
  tools: Array<{ name: string; description?: string; parameters?: unknown; bytes: number }>
  schemaBytes: number
  providerActualTokens: unknown[]
}

export function readCapturedModelRequests(dataDir: string): CapturedModelRequest[] {
  const root = join(dataDir, 'model-requests')
  if (!existsSync(root)) return []
  const out: CapturedModelRequest[] = []
  const entries = readdirSync(root, { recursive: true, encoding: 'utf8' })
  for (const rel of entries) {
    if (!rel.endsWith('.call.json')) continue
    const callPath = join(root, rel)
    const call = JSON.parse(readFileSync(callPath, 'utf8')) as {
      createdAt?: string
      params?: { kind?: string; model?: string }
      sectionsHash?: string
      toolsHash?: string
      attempts?: Array<{ providerActualTokens?: unknown }>
    }
    if (call.params?.kind !== 'inference') continue
    const dir = dirname(callPath)
    const sections = JSON.parse(readFileSync(join(dir, `${call.sectionsHash}.blob.json`), 'utf8')) as Array<{
      id: string
      order: number
      source?: string
      text: string
    }>
    const tools = JSON.parse(readFileSync(join(dir, `${call.toolsHash}.blob.json`), 'utf8')) as Array<{
      name: string
      description?: string
      parameters?: unknown
    }>
    const systemText = sections.map((s) => s.text).join('\n\n')
    const schemaBytes = Buffer.byteLength(JSON.stringify(tools))
    out.push({
      createdAt: call.createdAt ?? '',
      model: String(call.params?.model ?? ''),
      systemText,
      systemBytes: Buffer.byteLength(systemText),
      sections: sections.map((s) => ({ ...s, bytes: Buffer.byteLength(s.text) })),
      tools: tools.map((t) => ({
        ...t,
        bytes: Buffer.byteLength(
          JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }),
        ),
      })),
      schemaBytes,
      providerActualTokens: (call.attempts ?? []).map((a) => a.providerActualTokens ?? null),
    })
  }
  out.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  return out
}
