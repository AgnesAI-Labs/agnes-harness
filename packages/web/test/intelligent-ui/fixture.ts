import type { UiActionReceipt, UiReadResult, UiSurfaceRecord } from '@agnes/protocol/gen/intelligent-ui'
export const financeRecord = (revision = 1): UiSurfaceRecord => ({
  owner: 'agnes/intelligent-ui',
  lane: 'main',
  taskId: 'finance',
  createdSeq: 1,
  updatedSeq: revision,
  status: 'open',
  surface: {
    id: 'finance-review',
    revision,
    title: 'Reconciliation (USD cents)',
    placement: { inline: true, workbench: true },
    components: [
      {
        id: 'differences',
        kind: 'table',
        dataKey: 'rows',
        rowKey: 'id',
        columns: [
          { key: 'id', label: 'Transaction' },
          { key: 'amountCents', label: 'USD cents', format: 'number' },
        ],
        selection: 'multiple',
      },
      {
        id: 'adjustment',
        kind: 'form',
        dataKey: 'draft',
        schema: {
          type: 'object',
          required: ['reason'],
          properties: { reason: { type: 'string', title: 'Reason' } },
          additionalProperties: false,
        },
        actionIds: ['confirm'],
      },
      {
        id: 'amounts',
        kind: 'chart',
        dataKey: 'rows',
        chartType: 'bar',
        categoryKey: 'id',
        series: [{ key: 'amountCents', label: 'USD cents' }],
      },
      { id: 'buttons', kind: 'button-group', actionIds: ['confirm'] },
      {
        id: 'summary',
        kind: 'detail-card',
        title: 'Review summary',
        dataKey: 'summary',
        fields: [
          { key: 'amountCents', label: 'USD cents', format: 'currency' },
          { key: 'posted', label: 'Posted', format: 'date' },
        ],
        statusKey: 'status',
        secondaryKey: 'note',
      },
      { id: 'flow', kind: 'steps', title: 'Review progress', dataKey: 'steps' },
      { id: 'posted', kind: 'progress', title: 'Reviewed share', dataKey: 'progress' },
      { id: 'scan', kind: 'image', title: 'Receipt', dataKey: 'scan', alt: 'Receipt scan' },
      {
        id: 'when',
        kind: 'form',
        title: 'Posted on',
        dataKey: 'when',
        schema: {
          type: 'object',
          properties: { day: { type: 'string', format: 'date', title: 'Day' } },
          additionalProperties: false,
        },
      },
      { id: 'note', kind: 'text', dataKey: 'note' },
      {
        id: 'sections',
        kind: 'tabs',
        title: 'Context',
        tabs: [{ id: 'context', label: 'Context', componentIds: ['note'] }],
      },
    ],
    data: {
      rows: [{ id: 'txn-1', amountCents: 250 }],
      draft: { reason: revision === 1 ? 'Mismatch' : 'Updated difference' },
      summary: {
        amountCents: 250,
        posted: '2026-10-10',
        status: 'needs-review',
        note: 'Nothing is posted.',
      },
      steps: [
        { id: 'review', label: 'Review', state: 'active' },
        { id: 'confirm', label: 'Confirm', state: 'pending' },
      ],
      progress: { label: 'Reviewed', value: 1, total: 2 },
      scan: {
        source: {
          kind: 'data-url',
          dataUrl:
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        },
      },
      when: { day: '2026-10-10' },
      note: 'Amounts stay integer USD cents.',
    },
    actions: [
      {
        id: 'confirm',
        label: 'Confirm adjustment',
        tool: 'fde_finance_approve',
        argsTemplate: { reason: { from: 'input', key: 'adjustment', pointer: '/reason' } },
        paramsSchema: { type: 'object', properties: { reason: { type: 'string' } } },
        confirm: 'Confirm simulated adjustment? Nothing is posted.',
      },
    ],
  },
})
export const uiPage = (
  record = financeRecord(),
  actions: UiActionReceipt[] = [],
  lastSeq = 10,
): UiReadResult => ({ sessionId: 'session-finance', surfaces: [record], actions, lastSeq })
export const uiReceipt = (
  status: UiActionReceipt['status'],
  extra: Partial<UiActionReceipt> = {},
): UiActionReceipt => ({
  sessionId: 'session-finance',
  surfaceId: 'finance-review',
  revision: 1,
  actionId: 'confirm',
  commandId: 'command-1',
  seq: 11,
  duplicate: false,
  status,
  ...(status === 'pending-approval' ? { invocationId: 'invocation-1', approvalId: 'approval-1' } : {}),
  ...(status === 'succeeded' ? { invocationId: 'invocation-1', resultSeq: 12, seq: 13 } : {}),
  ...(status === 'failed'
    ? {
        failure: {
          code: 'NO_DISPATCH',
          message: 'Cancelled before dispatch',
          retryable: true,
          outcomeUnknown: false,
        },
      }
    : {}),
  ...(status === 'rejected'
    ? { refusal: { reason: 'invalid', code: 'UI_INVALID', message: 'Invalid reason' } }
    : {}),
  ...extra,
})

/** The record ask_user_question leaves behind (packages/base/extensions/interaction/src/question.ts). */
export const questionRecord = (status: UiSurfaceRecord['status'] = 'open'): UiSurfaceRecord => ({
  owner: 'agnes/intelligent-ui',
  lane: 'main',
  taskId: 'question',
  createdSeq: 2,
  updatedSeq: 2,
  status,
  surface: {
    id: 'card-q',
    revision: 1,
    title: 'Questions',
    titleKey: 'ui.question.title',
    placement: { inline: true, workbench: false, preferred: 'inline' },
    components: [
      {
        id: 'answers',
        kind: 'form',
        dataKey: 'draft',
        actionIds: ['submit'],
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['format', 'topics'],
          properties: {
            format: {
              title: 'Which format do you want?',
              type: 'string',
              minLength: 1,
              enum: ['HTML slides', 'PPTX'],
              'x-ui-choices': ['HTML slides', 'PPTX'],
            },
            topics: {
              title: 'What should it cover?',
              type: 'array',
              minItems: 1,
              items: { type: 'string', minLength: 1, enum: ['Food', 'Transport'] },
              'x-ui-choices': ['Food', 'Transport'],
            },
          },
        },
      },
    ],
    data: { draft: {}, question: { kind: 'ask_user_question', deadline: 0, labels: { format: 'Format' } } },
    actions: [
      {
        id: 'submit',
        label: 'Submit',
        tool: 'ui_submit',
        style: 'primary',
        argsTemplate: { surfaceId: { literal: 'card-q' }, answers: { from: 'input', key: 'answers' } },
        paramsSchema: {
          type: 'object',
          required: ['surfaceId', 'answers'],
          additionalProperties: false,
          properties: { surfaceId: { const: 'card-q' }, answers: { type: 'object' } },
        },
      },
    ],
  },
})
