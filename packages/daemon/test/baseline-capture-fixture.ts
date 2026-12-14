import type { EventEnvelope } from '@agnes/protocol'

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
