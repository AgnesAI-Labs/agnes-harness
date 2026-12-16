/**
 * `tools.variant: lean` in a preset selects the lean tool set: read, write, edit, shell, agent and
 * stop. Each bundled extension reads it from the preset its Host container was assembled for.
 */
export function isLeanVariant(preset: Record<string, unknown> | undefined): boolean {
  return (preset?.tools as { variant?: unknown } | undefined)?.variant === 'lean'
}
