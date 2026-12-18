import assert from 'node:assert/strict'
import type { ContentBlock, RequestHeader, RequestSent, ToolCall, ToolResult } from '@agnes/protocol'
import { expect } from 'vitest'
import type { HostSession } from '../../src/index.js'
import { type CapturedRequest, expectExtends, renderedParts } from '../../testkit/index.js'
import { ordinarySkill } from './staged-model-fixture.js'

export const coordinationSkill = 'subagent-coordination'
export const routingHeading = 'Task-Shape Routing Matrix'
export const contractHeading = 'Self-Contained Delegation Contract Template'

export async function turn(
  session: HostSession,
  prompt: string,
  attachments: ContentBlock[] = [],
  signal = new AbortController().signal,
) {
  await session.enqueue('next-turn', {
    content: [{ type: 'text', text: prompt }, ...attachments],
    actor: session.d.actor,
    kind: 'prompt',
  })
  const outcome = await session.run({ until: 'turn-end', signal })
  signal.throwIfAborted()
  if (outcome.reason !== 'completed') {
    const tail = await session.scan({ order: 'desc', limit: 8 })
    throw new Error(`Turn did not complete: ${JSON.stringify({ outcome, tail })}`)
  }
}

export async function receipts(session: HostSession, fromSeq = 1) {
  return (await session.scan({ type: 'request/sent', fromSeq, order: 'asc', limit: 100 })).map(
    (row) => row.data as RequestSent,
  )
}

export async function toolResults(session: HostSession, names: string[], fromSeq = 1) {
  const calls = (await session.scan({ type: 'tool/call', fromSeq, order: 'asc', limit: 100 })).map(
    (row) => row.data as ToolCall,
  )
  const results = (await session.scan({ type: 'tool/result', fromSeq, order: 'asc', limit: 100 })).map(
    (row) => row.data as ToolResult,
  )
  expect(calls.map((call) => call.name)).toEqual(names)
  expect(results.map((result) => result.toolUseId)).toEqual(calls.map((call) => call.toolUseId))
  return results
}

const body = (request: CapturedRequest) => request.body as Record<string, unknown>
export const wireModels = (requests: readonly CapturedRequest[]) =>
  requests.map((request) => body(request).model)

export function expectSkillCatalog(request: CapturedRequest, coordination: boolean) {
  const prefix = stableWire(request)
  const catalog = /<available_skills>(.*?)<\/available_skills>/u.exec(prefix.system)?.[1]
  expect(catalog).toContain(`\\n${ordinarySkill}\\t`)
  expect(prefix.tools).toContain('"name":"skill_read"')
  expect(prefix.tools).not.toContain('"name":"fusion_guide"')
  expect(prefix.system).not.toContain('fusion_guide')
  expect(prefix.system).not.toContain(routingHeading)
  expect(prefix.system).not.toContain(contractHeading)
  if (coordination) expect(catalog).toContain(`\\n${coordinationSkill}\\t`)
  else expect(prefix.system).not.toContain(coordinationSkill)
  return prefix
}

export function expectSkillRead(result: ToolResult | undefined, name: string, marker: string) {
  expect(result).toMatchObject({
    structured: { name },
    content: [{ type: 'text', text: expect.stringContaining(marker) }],
  })
  expect(result?.isError).not.toBe(true)
}

export function expectCoordinationUnavailable(result: ToolResult | undefined) {
  expect(result).toMatchObject({
    isError: true,
    structured: { name: coordinationSkill, code: 'NOT_FOUND' },
  })
}

export function expectWireRoutingResult(request: CapturedRequest) {
  const data = body(request)
  const results =
    request.api === 'openai-responses'
      ? (data.input as Array<{ type: string }>).filter((item) => item.type === 'function_call_output')
      : request.api === 'openai-completions'
        ? (data.messages as Array<{ role: string }>).filter((message) => message.role === 'tool')
        : (data.messages as Array<{ content: Array<{ type: string }> }>).flatMap((message) =>
            message.content.filter((block) => block.type === 'tool_result'),
          )
  expect(JSON.stringify(results)).toContain(routingHeading)
  expect(request.raw.split(routingHeading)).toHaveLength(2)
}

export function stableWire(request: CapturedRequest) {
  const data = request.body as Record<string, unknown>
  const systemRoles = (message: { role?: string }) =>
    message.role === 'system' || message.role === 'developer'
  const system =
    request.api === 'openai-completions'
      ? (data.messages as Array<{ role?: string }>).filter(systemRoles)
      : request.api === 'openai-responses'
        ? (data.instructions ?? (data.input as Array<{ role?: string }>).filter(systemRoles))
        : data.system
  if (Array.isArray(system)) expect(system.length).toBeGreaterThan(0)
  expect(data.tools).toBeDefined()
  expect(system).toBeDefined()
  return { tools: JSON.stringify(data.tools), system: JSON.stringify(system) }
}

export function expectAdjacent(requests: readonly CapturedRequest[], sent: readonly RequestSent[]) {
  expect(requests).toHaveLength(sent.length)
  const last = new Map<string, CapturedRequest>()
  for (const [i, receipt] of sent.entries()) {
    const request = requests[i]
    assert(request)
    expect((request.body as Record<string, unknown>).model).toBe(receipt.model.id)
    const key = JSON.stringify([receipt.model.route, receipt.model.id])
    const previous = last.get(key)
    if (previous) {
      const msgParts = renderedParts(previous).filter((part) => /^(?:messages|input)\[\d+\]$/u.test(part.key))
      if (msgParts.at(-1)?.bytes.includes('Current plan (revision ')) {
        expect(msgParts.slice(0, -1).some((part) => part.bytes.includes('Current plan (revision '))).toBe(
          false,
        )
        expectExtends(previous, request, { throughMessage: msgParts.length - 1 })
      } else {
        expectExtends(previous, request)
      }
    }
    last.set(key, request)
  }
}

export async function expectStableHashes(session: HostSession, sent: readonly RequestSent[], fromSeq = 1) {
  // The derived ledger header carries the system hash even for providers whose sent stamp is null.
  const rows = await session.scan({ type: 'request/header', fromSeq, order: 'asc', limit: 100 })
  const headers = rows.map((row) => row.data as RequestHeader)
  expect(headers).toHaveLength(sent.length)
  expect(headers.length).toBeGreaterThan(0)
  // Model capabilities can affect both sections and tools. Use exactly the same
  // session/route/model boundary as expectAdjacent, including returns after a switch.
  const prefixes = new Map<string, RequestHeader>()
  for (const [i, header] of headers.entries()) {
    const receipt = sent[i]
    assert(receipt)
    const key = JSON.stringify([receipt.model.route, receipt.model.id])
    const first = prefixes.get(key)
    if (first) {
      expect(header.prompt_prefix_hash).toBe(first.prompt_prefix_hash)
      expect(header.tool_schema_hash).toBe(first.tool_schema_hash)
    } else {
      expect(header.prompt_prefix_hash).toMatch(/^[a-f0-9]{64}$/u)
      expect(header.tool_schema_hash).toMatch(/^[a-f0-9]{64}$/u)
      prefixes.set(key, header)
    }
    expect(receipt.tool_schema_hash).toBe(header.tool_schema_hash)
  }
}

export function expectThinking(request: CapturedRequest, level?: 'low' | 'medium' | 'high') {
  const data = request.body as Record<string, unknown>
  switch (request.api) {
    case 'anthropic-messages':
      if (level) {
        expect(data.thinking).toMatchObject({ type: 'adaptive' })
        expect(data.output_config).toMatchObject({ effort: level })
      } else {
        if (data.model === 'claude-opus-4-6') expect(data.thinking).toMatchObject({ type: 'adaptive' })
        else expect(data).not.toHaveProperty('thinking')
        expect(data).not.toHaveProperty('output_config.effort')
      }
      return
    case 'openai-completions':
      expect(data.reasoning_effort).toBe(level)
      return
    case 'openai-responses':
      if (level) expect(data.reasoning).toMatchObject({ effort: level })
      else expect(data).not.toHaveProperty('reasoning')
  }
}
