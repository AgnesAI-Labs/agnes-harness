/**
 * Bench build only (`tools.eval_tweaks` arg-aliases). Models trained on other harnesses send edit's
 * `oldText`/`newText` and Claude Code's `run_in_background`; each slip counts toward disabling the
 * tool, which in an `agh -p` run lasts the whole run. The aliases are mapped before validation; the
 * tool definitions are unchanged. A standard key the model also sent wins and the alias is dropped.
 */
const ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  edit: { oldText: 'old_string', newText: 'new_string' },
  shell: { run_in_background: 'background' },
}

export function normalizeEvalArgAliases(name: string, args: unknown): unknown {
  const aliases = ALIASES[name]
  if (!aliases || !args || typeof args !== 'object' || Array.isArray(args)) return args
  const input = args as Record<string, unknown>
  if (!Object.keys(aliases).some((alias) => alias in input)) return args
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    const target = aliases[key]
    if (target === undefined) out[key] = value
    else if (!(target in input)) out[target] = value
  }
  return out
}
