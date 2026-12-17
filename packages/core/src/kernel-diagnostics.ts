/**
 * The closed set of `x/core/*` diagnostic names. These include
 * `registers-rebuilt` by the materialization check on open, `contribute-conflict`,
 * `context-breakdown`, `model-retry`, `request-media-window` and `request-media-images` by inference, plus
 * `manual-compaction` by the explicit session operation. A name missing from here stops `diag`
 * compiling at its call site, which is the point of closing the set rather than accepting any string.
 */
export const CORE_DIAG_NAMES = [
  'projection-failed',
  'seam-failed',
  'hook-failed',
  'hook-context-overflow',
  'hook-compact-plan-ignored',
  'hook-quota',
  'operation-failed',
  'compaction-failed',
  'manual-compaction',
  'approval-callback-rejected',
  'invariant',
  'preset-switch',
  'refine-rollback',
  'budget-recount',
  'child-interrupted',
  'resume-closed',
  'ledger-tail-recovered',
  'tool-missing-on-resume',
  'tool-policy-refused-on-resume',
  'registers-rebuilt',
  'contribute-conflict',
  'context-breakdown',
  'turn-wait',
  'request-media-window',
  'request-media-images',
  'model-retry',
  'tool-source-pending',
  'memory-external-change',
  'refinement-prefix-change',
] as const
export type CoreDiagName = (typeof CORE_DIAG_NAMES)[number]
