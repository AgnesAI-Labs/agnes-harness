// Stub tool logic of the context evaluation kit: what a benchmark or trajectory tool returns.
//
// One "spec" file per run describes the tools (written by run.ts before the session starts) and one
// "state" file carries what the runner changes while the session runs (the current turn, the tools on
// offer, the state epoch of a trajectory, whether a re-read must fail). Every call is appended to the
// calls log (the re-read counter and the record of which value version each call was served).
//
// Used by the stdio MCP server (stub-server.mjs, arms a and b) and imported directly by the in-process
// driver (arm bp), so every arm gets identical tool behaviour. Plain JavaScript, no dependencies: the
// MCP server is started by the product with a bare `node`.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'

export function loadSpec(specPath) {
  const spec = JSON.parse(readFileSync(specPath, 'utf8'))
  const readState = () =>
    existsSync(spec.stateFile) ? JSON.parse(readFileSync(spec.stateFile, 'utf8')) : { turn: 0 }
  const log = (row) => appendFileSync(spec.callsLog, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`)

  // AGH compiles a remote tool's input schema with Ajv in strict mode and knows only the formats `uri`
  // and `date-time` (packages/base/src/mcp-json-schema.ts); any other `format` makes it drop the tool
  // while the server still shows as connected. Upstream BFCL marks float parameters with
  // `format: "float"` (and one date), on 32 of the 80 single-turn items and four multi-turn classes, so
  // those annotations are left out of what the stub offers. The description upstream adds beside it
  // ("This is a float type value.") stays. The frozen manifest keeps the upstream form.
  const KNOWN_FORMATS = new Set(['uri', 'date-time'])
  const offerable = (node) => {
    if (Array.isArray(node)) return node.map(offerable)
    if (!node || typeof node !== 'object') return node
    const out = {}
    for (const [k, v] of Object.entries(node)) {
      if (k === 'format' && typeof v === 'string' && !KNOWN_FORMATS.has(v)) continue
      // Two upstream entries (multiple_0, multiple_15) carry the non-standard keyword `optional: true`,
      // which strict mode also refuses.
      if (k === 'optional' && typeof v === 'boolean') continue
      out[k] = offerable(v)
    }
    return out
  }

  /** The tools on offer now: all of the spec's, or the subset the state file names (held-out tools). */
  function listTools() {
    const offered = readState().offered
    return spec.tools.filter((t) => !offered || offered.includes(t.name)).map((t) => ({ ...t, parameters: offerable(t.parameters) }))
  }

  async function callBfclMulti(name, args, state) {
    const b = spec.backend
    const res = await fetch(`${b.url}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        run: spec.runId,
        entryId: b.entryId,
        initialConfig: b.initialConfig,
        involvedClasses: b.involvedClasses,
        longContext: b.longContext,
        calls: [{ name, args }],
      }),
    })
    const body = await res.json()
    if (!res.ok) throw new Error(`tool backend: ${body.error ?? res.status}`)
    log({ turn: state.turn, name, args, call: body.calls[0], result: body.results[0] })
    return { text: body.results[0], isError: false }
  }

  function callTrajectory(tool, name, args, state) {
    const epoch = state.epoch ?? 0
    const failing = (state.failing ?? []).includes(name)
    let out
    let oneShotKey
    if (failing) {
      out = { text: tool.failure ?? `ERROR: ${name} is unavailable (upstream returned 503). No value was read.`, isError: true, version: null }
    } else if (tool.kind === 'one-shot') {
      // An expensive external result that can be fetched once: per value of the keyed argument when the
      // tool's results are keyed, otherwise once at all. A repeat is refused, not replayed.
      const v0 = tool.versions[0]
      oneShotKey = typeof v0 === 'string' ? '*' : String((args ?? {})[v0.byArg] ?? '')
      if (oneShotServed(name, oneShotKey)) {
        out = { text: tool.refused ?? `ERROR: ${name} cannot be fetched again (single-use quota spent).`, isError: true, version: null }
      } else {
        out = { text: pick(tool, args, 0), isError: false, version: 0 }
      }
    } else {
      // 'state' and 'static': the value of the current epoch (static tools have one version).
      const version = Math.min(epoch, (tool.versions?.length ?? 1) - 1)
      out = { text: pick(tool, args, version), isError: false, version }
    }
    log({ turn: state.turn, epoch, name, args, version: out.version, isError: out.isError, chars: out.text.length, ...(oneShotKey === undefined ? {} : { oneShotKey }) })
    return { text: out.text, isError: out.isError }
  }
  // One-shot state is read from the calls log, so it survives a restart of the server within a run.
  function oneShotServed(name, key) {
    if (!existsSync(spec.callsLog)) return false
    return readFileSync(spec.callsLog, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .some((r) => r.name === name && r.version === 0 && r.oneShotKey === key)
  }
  function pick(tool, args, version) {
    const v = tool.versions[version]
    if (typeof v === 'string') return v
    // Keyed values: { byArg: 'key', values: { a: '...', b: '...' }, missing: '...' }
    const key = String((args ?? {})[v.byArg] ?? '')
    return v.values[key] ?? v.missing ?? `ERROR: unknown ${v.byArg} "${key}"`
  }

  async function callTool(name, args) {
    const state = readState()
    const tool = listTools().find((t) => t.name === name)
    if (!tool) {
      log({ turn: state.turn, name, args, unknown: true })
      return { text: `ERROR: tool ${name} is not available`, isError: true }
    }
    if (spec.mode === 'bfcl-single') {
      log({ turn: state.turn, name, args })
      return { text: JSON.stringify({ result: 'OK', detail: `${name} executed successfully. Its output is not shown in this environment.` }), isError: false }
    }
    if (spec.mode === 'bfcl-multi') {
      try {
        return await callBfclMulti(name, args ?? {}, state)
      } catch (e) {
        log({ turn: state.turn, name, args, bridgeError: String(e?.message ?? e) })
        return { text: `ERROR: ${String(e?.message ?? e)}`, isError: true }
      }
    }
    return callTrajectory(tool, name, args, state)
  }

  return { spec, listTools, callTool, readState }
}
