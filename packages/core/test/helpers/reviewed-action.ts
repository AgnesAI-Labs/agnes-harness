import type { ActionReady, ActionReviewPort } from '../../src/index.js'

// Stable, local-only review for tests that exercise dispatch rather than the review protocol.
export function reviewedAction() {
  const ready: ActionReady = {
    kind: 'write',
    mode: 'app',
    risk: 'ordinary',
    approval: 'covered',
    subjectRevision: 'scope',
    operationId: 'op',
    actionId: 'action',
    reviewId: 'review',
    planRevision: 'plan',
    expiresAt: '2099-01-01T00:00:00Z',
    cancelEpoch: 0,
    summary: 'Update the sample field',
  }
  const actionReview: ActionReviewPort = {
    instanceId: 'sample',
    integrity: 'digest',
    generation: 'generation',
    prepare: async () => ready,
    recheck: async () => ready,
    commitCheck: () => true,
    issuePermit: async () => 'permit',
    invocation: () => ({ invoke: async () => null }),
  }
  return {
    source: 'test/action',
    trust: 'builtin',
    packageIdentity: '@test/device',
    packageVersion: '1.0.0',
    executionDomain: 'host-native-action',
    actionReview,
  } as const
}
