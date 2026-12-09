import { captureToolResult } from '@agnes/base/computer-use'
import { toLedgerContent } from '@agnes/core-effects/effects/tool-result'
import type { ArtifactRef, EventEnvelope } from '@agnes/protocol'

export function screenshotRow(sha256: string): EventEnvelope {
  return {
    seq: 3,
    ts: '2026-09-17T00:00:00.000Z',
    id: '01J6ZM2Q3R4S5T6V7W8X9Y0Z03',
    lane: 'main',
    type: 'tool/result',
    v: 1,
    actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
    origin: 'tool:computer_use',
    trust: 'untrusted',
    sourceEventSeqs: [2],
    data: {
      toolUseId: 'call-1',
      content: [{ type: 'resource_link', name: 'image', uri: `artifact://${sha256}`, mimeType: 'image/png' }],
      isError: false,
      enforcement: { level: 'full', scope: [] },
      authz: { decisionId: 'n/a' },
    },
  } as unknown as EventEnvelope
}

export async function baselineCapture(
  ref: ArtifactRef,
  stripped: boolean | 'ref' | 'partial' | 'partial-image' | 'inventory',
) {
  const result = screenshotRow(ref.sha256)
  const unused = async () => {
    throw Error('unexpected artifact access')
  }
  const capture = await captureToolResult(
    {
      mode: 'vision',
      width: 100,
      height: 100,
      target: {},
      elements: [],
      image: { ref, mime: 'image/png', width: 100, height: 100, digest: ref.sha256 },
    },
    { artifacts: { put: unused, get: unused, submitJob: unused, poll: unused, cancel: unused } },
  )
  const tool = { toolUseId: 'call-1', name: 'computer_use' }
  const envelope = (seq: number, type: string, data: unknown, extra = {}) =>
    ({
      ...result,
      seq,
      id: '01J6ZM2Q3R4S5T6V7W8X9Y0Z0' + seq,
      type,
      origin: 'system',
      trust: 'trusted',
      data,
      sourceEventSeqs: [],
      ...extra,
    }) as EventEnvelope
  const policy = {
    isReadOnly: true,
    isDestructive: false,
    isOpenWorld: true,
    isConcurrencySafe: false,
    requiresApproval: 'never',
    replay: 'safe',
    approvalScopes: [],
    policyVersion: 'v1',
  }
  return [
    envelope(
      1,
      'tool/call',
      {
        ...tool,
        args: { action: stripped === 'inventory' ? 'list_apps' : 'capture' },
        ordinal: 0,
        executionDomain: 'host-computer-use',
        resolvedPolicy: policy,
        definitionFingerprint: 'a'.repeat(64),
        policyHash: 'b'.repeat(64),
      },
      { origin: 'model' },
    ),
    envelope(2, 'effect/intent', { effectId: 'capture', kind: 'tool', replay: 'safe', tool, argsSeq: 1 }),
    envelope(
      3,
      'x/core/tool-dispatch',
      { version: 1, toolUseId: tool.toolUseId, phase: 'responded' },
      { ignorable: true, sourceEventSeqs: [1] },
    ),
    envelope(
      4,
      'tool/result',
      {
        ...(result.data as object),
        content: toLedgerContent(
          stripped === 'ref' || stripped === 'inventory' ? [{ type: 'ref', ref }] : capture.content,
        ),
        artifactRefs: capture.content.flatMap((block) => (block.type === 'text' ? [] : [block.ref])),
        ...(stripped === 'partial'
          ? { structured: { ok: true, action: 'capture' } }
          : stripped === 'partial-image'
            ? { structured: { ok: true, action: 'capture', image: { artifact: {} } } }
            : stripped
              ? {}
              : { structured: capture.structured }),
      },
      { origin: 'tool:computer_use', trust: 'untrusted', sourceEventSeqs: [1] },
    ),
    envelope(5, 'effect/settled', { effectId: 'capture', outcome: 'ok', durationMs: 12 }),
  ]
}
