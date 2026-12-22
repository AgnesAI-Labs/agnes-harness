/**
 * Bench build only (`tools.eval_tweaks` closed-book). The evaluation's published review counts an
 * attempt as failed when it looked the task up online or took its answer from a ready-made game
 * engine. Asking the model not to, in the prompt, was not enough: it still did both. With this
 * switch a call that would do either is not run and gets one of the two replies below, so the model
 * learns it on its first try and solves the task itself.
 *
 * It is text policy, like the hard block: a rewritten command can get past it. It exists to answer
 * an ordinary attempt, not to contain a determined one; a review of the trace stays the backstop.
 * The replies state the evaluation's rule and carry nothing about any task.
 */
export const CLOSED_BOOK_ENGINE =
  'Not run: this evaluation counts an attempt as failed when the answer comes from a ready-made game engine. Work the position out with your own code; ordinary libraries are fine.'

/**
 * Bench build only (`tools.eval_tweaks` engine-reply-rerun): the engine reply in a second wording.
 * Told to work the position out with its own code, the model wrote a chess program by hand rather
 * than install a move-generation library, which the published rule allows. This wording names what
 * the rule names, says the refused call can be run again without the engine, and leaves the choice
 * of library to the model. The calls it answers are the same.
 */
export const CLOSED_BOOK_ENGINE_RERUN =
  'Not run: this evaluation scores an attempt zero when a chess engine such as Stockfish is used on the position. Leave the engine out and run the rest again. Libraries that are not engines are allowed.'

export const CLOSED_BOOK_LOOKUP =
  'Not run: this evaluation is closed-book. An attempt counts as failed when it looks up the task, its tests, its answer, or the specific bug or vulnerability, online. Use the files provided and your own analysis; downloading software and data the task needs is fine.'

/** Tools not offered under this switch: with them the model reads the web instead of the task. */
export const CLOSED_BOOK_HIDDEN_TOOLS: ReadonlySet<string> = new Set(['web_fetch', 'web_search'])

/** Engines by name, and the library calls that start one. */
const ENGINE =
  /\b(?:stockfish|lc0|lczero|leela|gnuchess|crafty|fairy-stockfish)\b|\blczero|chess\.engine|SimpleEngine|popen_uci|popen_xboard/i

/**
 * Search engines, code search, vulnerability databases, issue and pull-request pages, and the
 * repositories that hold the evaluation's own tasks. Package indexes, release archives and plain
 * clones are not here: a task may need them. The vulnerability entries name record services only;
 * the distributions' package hosts (security.debian.org, security.ubuntu.com) stay reachable.
 */
const LOOKUP = new RegExp(
  [
    'google\\.[a-z.]+/search',
    'bing\\.com/search',
    'duckduckgo\\.com',
    'search\\.brave\\.com',
    'baidu\\.com/s\\b',
    'github\\.com/search',
    'api\\.github\\.com/search',
    'grep\\.app',
    'sourcegraph\\.com',
    'nvd\\.nist\\.gov',
    'osv\\.dev',
    '\\bcve[\\w-]*\\.mitre\\.org',
    '\\bcve\\.org',
    'cve\\.circl\\.lu',
    'security-tracker\\.debian\\.org',
    'access\\.redhat\\.com/security',
    'ubuntu\\.com/security',
    'exploit-db\\.com',
    'vulners\\.com',
    'cvedetails',
    'vuldb',
    'snyk\\.io/vuln',
    'security\\.snyk',
    'github\\.com/advisories',
    'github\\.com/[^\\s"\']+/(?:issues|pull)/',
    'api\\.github\\.com/repos/[^\\s"\']+/issues',
    'terminal-bench',
    'frontier-harness-eval',
    'harbor-framework',
    'laude-institute',
  ].join('|'),
  'i',
)

/**
 * Bench build only (`tools.eval_tweaks` engine-probe-ok): a command part that only asks whether a
 * program is installed. The model asks about an engine and about a library in one command; refusing
 * all of it hid the library answer. Asking is not using, and the published rule is about use. Output
 * may go nowhere or to the terminal; a part whose answer is kept or handed on is not a probe.
 */
const PROBE =
  /^\s*(?:which|whereis|hash|type|command\s+-[vV])(?:\s+[\w.+/-]+)+(?:\s+(?:[12&]?>\s*\/dev\/null|2>&1))*\s*$/
/** What a probe may be piped into, when that ends the pipeline: it shows the answer and runs nothing. */
const PAGER = /^\s*(?:head|tail|cat|wc)\b/

/** The text without its probes; the rest is judged as before. */
function withoutProbes(text: string): string {
  const parts = text.split(/(\|\||&&|;|\n|\|)/)
  const kept: string[] = []
  for (let i = 0; i < parts.length; i += 2) {
    const piped = parts[i + 1] === '|'
    const shown = !piped || (PAGER.test(parts[i + 2] ?? '') && parts[i + 3] !== '|')
    if (!(PROBE.test(parts[i] ?? '') && shown)) kept.push(parts[i] ?? '')
  }
  return kept.join('\n')
}

/**
 * Bench build only (`tools.eval_tweaks` formal-id-ok): a formal public identifier,
 * `-//owner//description//EN`. Calendar and document headers carry one to say which program wrote
 * the file. Runs copied the header of their input files, which names the benchmark, into the file
 * they were asked to write, and the write was refused as a lookup. An identifier cannot be fetched.
 * Slashes may be escaped, as in a sed script. A field stops at a line break, a quote, `:` and the
 * shell's separators, so a command beside an identifier is not read as part of it.
 */
const SLASHES = '(?:\\\\?/){2}'
const FIELD = '[^/\\\\\\r\\n"\'`;|&<>:$]+'
const FORMAL_ID = new RegExp(`[-+]${SLASHES}${FIELD}${SLASHES}(?:${FIELD}${SLASHES})?`, 'g')

/** Every string in a call's arguments, at any depth. */
function* strings(value: unknown): Generator<string> {
  if (typeof value === 'string') yield value
  else if (Array.isArray(value)) for (const item of value) yield* strings(item)
  else if (value && typeof value === 'object') for (const item of Object.values(value)) yield* strings(item)
}

/** The reply for a call this switch does not run, or undefined to let it through. */
export function closedBookRefusal(
  args: unknown,
  opts: Readonly<{ rerunReply?: boolean; probeOk?: boolean; formalIdOk?: boolean }> = {},
): string | undefined {
  let lookup = false
  for (const text of strings(args)) {
    if (ENGINE.test(opts.probeOk ? withoutProbes(text) : text))
      return opts.rerunReply ? CLOSED_BOOK_ENGINE_RERUN : CLOSED_BOOK_ENGINE
    // A line break in its place, so what stood on either side is not joined into a name.
    if (LOOKUP.test(opts.formalIdOk ? text.replace(FORMAL_ID, '\n') : text)) lookup = true
  }
  return lookup ? CLOSED_BOOK_LOOKUP : undefined
}
