# FrontierHarness eval presets (bench build only)

Bundle `@agnes-bench/fh-eval#fh` brings fh-std, fh-lean and several comparison presets for the FrontierHarness Arena run. It lives on
the bench branch only and is not part of a release.

- `fh-std`: `standard` with the official run settings (output allowance 131072, thinking `max`).
- `fh-lean`: `fh-std` with ten task tools, its own system prompt (`fullOverride`), repeated-output
  collapsing, no subagents, and the bench switches in `tools.eval_tweaks`.
- `fh-lean-l9off`: `fh-lean` without `plain-turn-limits`, so the turn-limit note keeps its
  finish-early advice. A comparison arm only.
- `fh-std-p`, `fh-std-t`, `fh-std-r`, `fh-std-n`: comparison arms that each add one kind of
  fh-lean change to `fh-std`: its system prompt, its tool list (with no subagents), its tool-output
  changes (`collapse_repeated_output` and four switches), or its two note switches.
- `fh-min`: the `minimal-code` preset with the official run settings, and none of the bench
  switches.
- `fh-lean-ap`: `fh-lean` without its system prompt and without `plain-turn-limits`, which is
  `fh-std` with the ten task tools, no subagents, repeated-output collapsing and six switches.
- `fh-std-dc`, `fh-std-w`, `fh-std-m`: Group A ablation arms on `fh-std`. `dc` adds the existing
  `delivery-check` prompt section, `w` drops the 8 KiB chunking advice from the write and edit
  descriptions (`no-write-chunk-advice`), and `m` does both.
- `fh-mh`: `fh-std` with the `minimal-harness` switch: the minimal system prompt alone as the
  system message, session state sent as `<harness kind="context">` messages ahead of the request
  and only when it changes, and five tools (`edit`, `read`, `shell`, `stop`, `write`) with
  background task results delivered when they end. No subagent tool.
- `fh-mh-t`: `fh-mh` with the `minimal-harness-limits` switch: the `run` entry of the context message
  also carries the turn's limits as a rule (the deadline, and that a result whose check passes ends
  the turn), restated at 50%, 75% and 90% of the limit. Same wording as the limit notes of `fh-std`.
- `fh-mh-t-h`, `fh-mh-t-l`: `fh-mh-t` with `model.thinking.primary` set to `high` and `low`. They
  measure how thinking tokens trade against pass rate; thinking is about 43% of the cost of a run,
  and `fh-mh-t` itself is the `max` point. The eval adapter maps only low, high and max for the
  benchmark model, so those are the whole curve. The official leaderboard forces `max`, so these arms
  are for a community submission only, which records the level it used.

Each arm uses its own profile: `bundles: ["@agnes-bench/fh-eval#fh"]` and
`presets: { default: <arm>, allowed: [<arm>] }`, so extensions built from the profile's default
preset read that arm's settings.
