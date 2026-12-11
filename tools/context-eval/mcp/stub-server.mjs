#!/usr/bin/env node
// Local stdio MCP server of the context evaluation kit: `node stub-server.mjs <spec.json>`.
// Newline-delimited JSON-RPC 2.0 (MCP stdio transport). Tools and their frozen behaviour come from
// stub-core.mjs; when the state file changes the offered tools, a tools/list_changed notice is sent.
import { watchFile } from 'node:fs'
import { createInterface } from 'node:readline'
import { loadSpec } from './stub-core.mjs'

const specPath = process.argv[2]
if (!specPath) {
  process.stderr.write('usage: stub-server.mjs <spec.json>\n')
  process.exit(2)
}
let core
const coreNow = () => (core ??= loadSpec(specPath))
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
const toolView = (t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })

let lastOffered = ''
let initialized = false
function watchState() {
  const c = coreNow()
  lastOffered = JSON.stringify(c.listTools().map((t) => t.name))
  watchFile(c.spec.stateFile, { interval: 200 }, () => {
    const now = JSON.stringify(c.listTools().map((t) => t.name))
    if (now !== lastOffered) {
      lastOffered = now
      if (initialized) send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    }
  })
}

async function handle(msg) {
  if (msg.method === 'initialize') {
    watchState()
    return {
      protocolVersion: msg.params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'context-eval-stub', version: '1.0.0' },
    }
  }
  if (msg.method === 'ping') return {}
  if (msg.method === 'tools/list') return { tools: coreNow().listTools().map(toolView) }
  if (msg.method === 'tools/call') {
    const out = await coreNow().callTool(msg.params?.name, msg.params?.arguments ?? {})
    return { content: [{ type: 'text', text: out.text }], isError: out.isError }
  }
  if (msg.method === 'resources/list') return { resources: [] }
  if (msg.method === 'prompts/list') return { prompts: [] }
  throw Object.assign(new Error(`method not found: ${msg.method}`), { code: -32601 })
}

const rl = createInterface({ input: process.stdin })
rl.on('line', async (line) => {
  if (!line.trim()) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (msg.method === 'notifications/initialized') initialized = true
  if (msg.id === undefined || msg.method === undefined) return
  try {
    send({ jsonrpc: '2.0', id: msg.id, result: await handle(msg) })
  } catch (e) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: e.code ?? -32000, message: String(e.message ?? e) } })
  }
})
rl.on('close', () => process.exit(0))
