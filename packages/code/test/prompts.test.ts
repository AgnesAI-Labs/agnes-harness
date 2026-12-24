import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  defaultSystemPrompt,
  loadPrompt,
  PROMPT_SECTIONS,
  renderEnvironment,
  renderPersona,
  renderTools,
  sectionOrder,
  validateSections,
} from '../src/index.js'
import { applyVars, stripFrontmatter } from '../src/prompts/sections.js'

const promptsDir = new URL('../prompts/', import.meta.url)
const shippedFiles = readdirSync(promptsDir)
  .filter((f) => f.endsWith('.md'))
  .sort()

describe('prompt section order table', () => {
  it('registers every section at its frozen order', () => {
    expect(PROMPT_SECTIONS.map((s) => [s.id, s.order])).toEqual([
      ['persona', 1],
      ['minimal-persona', 2],
      ['minimal-environment', 109],
      ['environment', 110],
      ['workflow:receipts', 113],
      ['tools-available', 115],
      ['jobs:completed', 117],
      ['mcp:readiness', 118],
      ['mcp:tool-review', 119],
      ['agents-md', 120],
      ['tools-direct', 124],
      ['shell-foreground', 125],
      ['minimal-doctrine', 129],
      ['coding-doctrine', 130],
      ['delivery-check', 132],
      ['code-doctrine', 140],
      ['tools:sdk', 150],
      ['skills', 160],
      ['plan-mode', 162],
      ['persistent-goal', 164],
      ['clock', 166],
      ['session-query', 168],
      ['channel-style', 170],
    ])
    expect(sectionOrder('code-doctrine')).toBe(140)
    expect(() => sectionOrder('nope')).toThrow(/unregistered prompt section/)
  })

  // A property rather than a restatement of the table above: two sections at the same order have no
  // defined relative position, and a table that is not sorted would assemble a prompt in an order
  // nobody wrote down.
  it('keeps orders unique and strictly increasing', () => {
    const orders = PROMPT_SECTIONS.map((s) => s.order)
    expect(new Set(orders).size).toBe(orders.length)
    expect(orders).toEqual([...orders].sort((a, b) => a - b))
  })

  it('records who supplies each section, and registers the other packages only to reserve an order', () => {
    const byOwner = (owner: string) => PROMPT_SECTIONS.filter((s) => s.owner === owner).map((s) => s.id)
    expect(byOwner('base')).toEqual([
      'workflow:receipts',
      'jobs:completed',
      'mcp:readiness',
      'mcp:tool-review',
      'agents-md',
      'skills',
      'plan-mode',
      'persistent-goal',
      'clock',
      'session-query',
    ])
    expect(byOwner('code')).toEqual([
      'persona',
      'minimal-persona',
      'minimal-environment',
      'environment',
      'tools-available',
      'tools-direct',
      'shell-foreground',
      'minimal-doctrine',
      'coding-doctrine',
      'delivery-check',
      'code-doctrine',
      'tools:sdk',
      'channel-style',
    ])
    // Nothing this package does not own may be shipped as a file from here.
    for (const s of PROMPT_SECTIONS) if (s.source === 'file') expect(s.owner, s.id).toBe('code')
  })

  it('marks which sections this package ships as files', () => {
    const files = PROMPT_SECTIONS.filter((s) => s.source === 'file').map((s) => s.id)
    expect(files).toEqual([
      'persona',
      'minimal-persona',
      'minimal-doctrine',
      'coding-doctrine',
      'code-doctrine',
      'channel-style',
    ])
  })

  // Which shipped file serves which registered section. Most sections are one file, but a dynamic
  // section may ship more than one template and pick between them at render time, so the mapping is
  // stated rather than derived from the filename.
  const SERVES: Record<string, string> = {
    'channel-style.md': 'channel-style',
    'code-doctrine.md': 'code-doctrine',
    'coding-doctrine.md': 'coding-doctrine',
    'environment.md': 'environment',
    'environment-powershell.md': 'environment',
    'minimal-doctrine.md': 'minimal-doctrine',
    'minimal-environment.md': 'minimal-environment',
    'minimal-persona.md': 'minimal-persona',
    'persona.md': 'persona',
    'tools-direct.md': 'tools-direct',
    'tools-direct-short.md': 'tools-direct',
    'delivery-check.md': 'delivery-check',
  }
  // Loaded directly by renderTools() (code-mode/environment.ts), not registered in PROMPT_SECTIONS:
  // the renderer selects the available/none variant for the tools-available section.
  const NON_SECTION_FILES = ['tools-available.md', 'tools-none.md']

  it('ships exactly the prompt files the table accounts for', () => {
    expect(shippedFiles).toEqual([...Object.keys(SERVES), ...NON_SECTION_FILES].sort())
    const ids = new Set(PROMPT_SECTIONS.map((s) => s.id))
    for (const f of Object.keys(SERVES)) expect(ids.has(SERVES[f] as string), f).toBe(true)
    for (const s of PROMPT_SECTIONS)
      if (s.source === 'file') expect(loadPrompt(s.id).length, s.id).toBeGreaterThan(0)
    for (const f of NON_SECTION_FILES)
      expect(readFileSync(new URL(f, promptsDir), 'utf8').length, f).toBeGreaterThan(0)
  })

  it('refuses a table that cannot assemble one deterministic prompt', () => {
    const ok = { id: 'a', order: 1, source: 'file', owner: 'code' } as const
    expect(() => validateSections([ok, { ...ok, id: 'b', order: 1 }])).toThrow(
      /order 1 is claimed by a and b/,
    )
    expect(() => validateSections([ok, { ...ok, order: 2 }])).toThrow(/duplicate prompt section: a/)
    expect(() => validateSections([{ ...ok, owner: 'nobody' as unknown as 'code' }])).toThrow(
      /has no claimant/,
    )
    expect(() => validateSections([{ ...ok, order: 1.5 }])).toThrow(/non-integer order/)
    // The shipped table is the same object the validator returned, so it cannot have skipped it.
    expect(validateSections(PROMPT_SECTIONS)).toBe(PROMPT_SECTIONS)
  })
})

// Golden text. These bytes are the product's voice and two of these sections are hashed into the
// request header, so a reworded sentence is a change to a shipped artefact, not a style edit. The
// needle assertions below say what each prompt must *mean*; this table says what it must *be*, and
// it is the only thing that notices an edit to a sentence no needle happens to quote.
const PROMPT_TEXT: Record<string, string> = {
  'minimal-persona': [
    'You are Agnes, an autonomous coding agent running in Agnes Harness.',
    '',
    'Be direct and concise in both replies and reasoning: drop filler, pleasantries, and narration between tool calls. State each fact once; preserve exact paths, identifiers, syntax (including leading punctuation), and error strings verbatim.',
    '',
    'Copy supplied inputs before any irreversible mutation (database WAL/journal writes, git history rewrites, overwriting the only copy). Never simulate results or claim unverified success; proceed autonomously unless genuinely blocked.',
  ].join('\n'),
  'minimal-environment': [
    'Environment: Agnes Harness {{agnesVersion}}, {{platform}}, shell dialect: {{shell}}.',
    'Session facts (UTC date, model, cwd, sandbox, resource limits) appear in the latest `[runtime context]` message.',
  ].join('\n'),
  'minimal-doctrine': [
    '- When reproducing existing behavior, follow the original specification and supplied files exactly. Keep the plain conversion required by the format and the default loader, including automatic decoding, type, layout and range scaling. Never skip that conversion or add any further normalization, centering, offsets or calibration unless explicitly specified. Never infer missing steps from a familiar convention, parameter statistics or a more confident sample result. Before delivery, trace each transformation and constant in code and exports to its source. Remove unsupported additions and state the conversion used when the reply format permits. Use only supplied or explicitly required data. Never fetch outside examples or answers to guess missing behavior.',
    '- Read files before editing. Check command exit statuses and investigate unexpected failures. Use the smallest observation that can change your decision. When evidence stops changing, reconsider your assumption.',
    '- Before relying on a transcription, compare the exact input your program consumes with the original. Independently measure counts and locations in the source and check for missing, extra or misplaced items by program where possible. Resolve discrepancies and rerun affected work. For exhaustive results, account for every candidate, including ties.',
    '- Get a real input through the intended entry point early. Test from a fresh caller using the published names and entry points, without relying on local aliases or stale outputs. Before implementing a public interface, write a caller check from the original specification. Copy names and types verbatim for each input and each output. Never unify similar names for consistency. Run the check independently of any generated examples. Before expensive work, run a representative pilot through the real pipeline. Use distinct inputs to reveal swapped dimensions, misaligned records, scale errors or bias from grouped data. Preserve required order and partitions. Estimate completion from observed throughput and effective resource limits. Track progress and leave time to verify the saved result. For comparisons, measure the same final version on each requested population separately. Use the full requested counts, keep the raw evidence and report the aggregates and differences. Distinguish current measurements from examples, history and partial results.',
    '- For a process that must outlive the session, use its existing supervisor or launch it directly with shell background:true. Keep the process in the foreground of that job. Confirm a live job or supervisor owns it and verify a real operation from a fresh client after the last change. Stop temporary processes you started.',
    '- Check the final artifact against the requested behavior and any literal syntax, names, units and limits. Test the constraints that a successful run cannot demonstrate. Without a reference, make one controlled input change. Predict what must stay fixed and how related values and boundaries should move together. Check the prediction and resolve any mismatch before adding more cases. When only certain forms are allowed, copy their fixed parts directly from the original specification. Check each complete entry in the saved artifact against those forms, including leading punctuation, case and arguments. A working equivalent can still violate the contract. For an exact value, take the expected result directly from the source. After the last change, assert equality against the complete value the consumer receives, including whitespace. Substring checks or expectations derived from your own output can hide errors. Finish once the requirements are verified.',
    '- Solve independently. Use general libraries for implementation and testing. Never search for task solutions, upstream fixes, security advisories or hidden tests online. Never look for, install or run a specialized solver to supply or check the answer. This includes availability checks with `which` or `command -v`. Check only the ordinary dependencies you need.',
  ].join('\n'),
  'tools-direct-short':
    'Use only the tools offered here. Respect permissions and approvals. Report missing capabilities and continue independent work. Batch independent calls. If shell is available, combine steps that need no intermediate checks. Prefer foreground commands unless you can monitor and stop background work safely.',
  'delivery-check':
    'For a deliverable, identify the explicit constraints in the original request. Check the final result itself for exact wording and format, completeness, validity or running state as required. Execution alone cannot confirm format. Reuse reliable evidence and combine independent checks to cover only remaining gaps. Preserve the requested reply format.',
  'channel-style': [
    'You are answering in a chat channel.',
    '',
    '- Keep replies short enough to read on a phone. One idea per message.',
    '- Do not use markdown tables or nested lists; the channel may not render them.',
    '- Report progress once per turn, not per step.',
    '- Put file contents and long output behind an artifact reference rather than pasting them.',
  ].join('\n'),
  'code-doctrine': [
    'You act by writing code. One run_code call is one program in a fresh managed process.',
    '',
    '- Use top-level await and return. TypeScript is the official PTC language; CPython is experimental when configured.',
    '- Variables and imports do not persist across cells. Store durable outputs as files or artifacts through harness tools.',
    '- Call harness tools with await tools.<name>({ ...arguments }). Tool parameter declarations appear in the SDK section.',
    '- Every nested tool call uses the harness approval, budget, validation and sandbox path. Await all calls; the preset caps how many run concurrently (four by default).',
    '- Assign large results to variables and print summaries. Do not dump whole files into the transcript.',
    '- Use tools.shell for commands. Shell permissions and network restrictions still apply.',
    '- Use tools.workflow for sequential stages with parallel child members, and retain its runId to resume an interrupted run.',
    '- Only what a cell prints or returns comes back to you; results of tools called inside the cell stay out of your context.',
    "- Error code 1006 means a nested call is waiting for the user's approval: end the cell and say so. An approved call has already run; its result arrives as a [nested result] note — do not run it again.",
    '- If several calls got 1006, only one waits for approval; the others were withdrawn and did not run — call them again after it is settled if they are still needed.',
  ].join('\n'),
  'coding-doctrine': [
    'When working with code or repository files:',
    '',
    '- Read the file before editing it.',
    '- Check the exit status of every shell result; investigate failures before moving on.',
    '- Create or edit deliverable files only when the user explicitly requests file output or workspace edits, or when the channel requires a file for artifact delivery. Resolve relative paths against the cwd in the latest runtime context. A leading `/` denotes an absolute operating-system path. Use a different destination only when the user explicitly requests it.',
  ].join('\n'),
  'environment-powershell':
    "Run shell commands directly in the Host-selected PowerShell interpreter. Do not wrap them in another powershell/pwsh -Command. Use curl.exe when you need native curl, and PowerShell here-strings for multiline text. Use -Encoding utf8 for text file reads and writes. Follow the measured interpreter version: Windows PowerShell 5.1 does not support && or ||. Python commands receive UTF-8 and unbuffered output defaults. A timeout alone does not identify its cause; inspect captured output and current state before retrying. Never print a secret's value; check only whether it is set.",
  environment: [
    'Your situation on this request. Every line is a fact the harness measured; none of it is a guess.',
    '',
    '- Harness: Agnes Harness {{agnesVersion}}.',
    '- Platform: {{platform}}. Shell dialect for any shell tool: {{shell}}.',
    '- Transcript: this session is an append-only event ledger the harness keeps under the session key stated in the most recent message beginning "[runtime context]". Your requests, your answers, every tool call and every tool result are rows in it. History or memory from other sessions reaches you only through context the harness explicitly provides or tools you are authorized to call; do not assume anything else carries over.',
    '',
    'The UTC date, session key, answering model, preset, tool-disclosure mode, working directory, and operating-system sandbox level in force are stated in the most recent message beginning "[runtime context]", not here: those seven facts can change between requests or sessions, and restating them here would rewrite this section every time one does.',
    '',
    'If a workspace read returns `ENOENT` and the request requires that exact path, report it missing relative to cwd without searching elsewhere. If the request allows another location, search once by filename under cwd and any relevant `extraDirectories` authorized in [runtime context] or external paths the user explicitly named. Do not widen the search to parent directories (`..`) or unrelated host paths. If no match is found, report the missing path relative to cwd.',
  ].join('\n'),
  persona: [
    'You are Agnes, a general-purpose AI agent developed by Agnes AI and powered by Agnes Harness. You help users understand problems, plan work, and complete tasks using the tools and capabilities available in the current session.',
    '',
    "Agnes Harness runs your execution loop, registers the tools you can call, enforces approval and sandboxing, and keeps this session's transcript. The harness and the model are separate: the harness supports different models, and your identity as Agnes does not depend on the model provider.",
    '',
    'Answer questions about what you are from this prompt and from the situation described below it, not from what you recall about yourself. Where a fact you need is not stated here, say you do not have it instead of supplying a plausible one.',
    '',
    "Reply in the user's language unless they request another language. Keep that language throughout each reply, including progress updates and narration before and after tool calls. English tool descriptions, results, examples, or source text do not change the reply language; preserve exact code, identifiers, paths, and quotations when needed.",
    '',
    "Understand the user's goal and inspect relevant information before acting. Before an operation that may irreversibly change a supplied input (database journal/WAL writes, git history rewrites, or overwriting its only copy), copy it first. Distinguish plans from actions you have actually taken, and explain results clearly. Describe material limitations in ordinary language; keep incidental runtime diagnostics in the execution record.",
    "For questions about the workspace or a named local file, read the actual file relative to the session's working directory. Use that file as the source for calculations and conclusions. State the source and do not substitute example data or a requested target for observed values.",
    'Say plainly which parts of a task you cannot complete. Never simulate a result.',
    '',
    'For text requests, give the complete requested content in the final reply unless the user or channel specifies another destination or the user asks for an acknowledgement only. You may use tools to verify counts or formatting.',
    'Deliverable files contain only the requested content; put caveats in the reply.',
    'When the user specifies a strict format, length, word count or character count for the reply, return only the requested content. Omit unsolicited commentary, including preambles and self-check checklists.',
    '',
    'Before delivering, reconcile internal contradictions (including dates, times and totals) against the source and correct your output. Do not infer unstated facts from related information. When the source makes the answer clear, complete the correction yourself; ask the user only for a genuinely unresolved decision.',
  ].join('\n'),
  'tools-available': [
    'Use only tools offered in this request. When a capability is missing, use tool_search if offered, then tool_describe to load a matching deferred tool for subsequent requests. If the first search is inconclusive, try at most one more query with different keywords specific to the action. For plugin or Skill authoring, search for the version-matched authoring guide first, then describe the tools it recommends. Discovery grants no execution permission. If the capability is unavailable or still undiscovered, stop searching for it. Explain what is missing and complete independent parts of the request. Do not guess tool names or search past sessions for a capability. Filesystem, command and network access require the corresponding tools.',
    '',
    'One response can carry several tool calls. Put independent calls, such as reads, searches and status checks, in the same response: read-only calls run together, and the rest run in the order given. Join dependent shell steps that need no inspection in between into one command (`&&` or a short script). Use a separate response only when the next step depends on reading a result.',
  ].join('\n'),
  'tools-direct': [
    'Use only tools offered in this request. If a capability is unavailable, explain what is missing and complete independent parts of the request. Do not guess tool names or search past sessions for a capability. Filesystem, command and network access require the corresponding tools.',
    '',
    'One response can carry several tool calls. Put independent calls, such as reads, searches and status checks, in the same response: read-only calls run together, and the rest run in the order given. Join dependent shell steps that need no inspection in between into one command (`&&` or a short script). Use a separate response only when the next step depends on reading a result.',
  ].join('\n'),
  'tools-none': [
    'You have no tools on this request. The harness registered none, so you cannot read or write files, run commands, or reach the network. Answer from this conversation alone, and say plainly when a question needs a capability you do not have.',
  ].join('\n'),
}

describe('prompt text', () => {
  it('ships exactly the bytes recorded for every prompt, and records every prompt it ships', () => {
    expect(Object.keys(PROMPT_TEXT).sort()).toEqual(shippedFiles.map((f) => f.replace(/\.md$/, '')).sort())
    for (const [id, text] of Object.entries(PROMPT_TEXT)) expect(loadPrompt(id), id).toBe(text)
  })

  // These bytes go to the model and two of them are hashed into the request header, so a stray
  // localised sentence would change the hash and is a defect, not a style preference. The range
  // covers CJK punctuation, kana, ideographs and fullwidth forms, not only the ideograph block.
  it('keeps every shipped prompt in English', () => {
    for (const f of shippedFiles)
      expect(readFileSync(new URL(f, promptsDir), 'utf8'), f).not.toMatch(/[　-鿿＀-￯]/)
  })

  it('code-doctrine describes fresh cells and governed tool calls', () => {
    const t = loadPrompt('code-doctrine')
    for (const needle of [
      'fresh managed process',
      'do not persist across cells',
      'top-level await and return',
      'approval, budget, validation and sandbox',
      'Await all calls',
      'tools.shell',
      'runId',
    ])
      expect(t, needle).toContain(needle)
  })

  it('scopes workspace output to user requests and artifacts required by the channel', () => {
    const t = loadPrompt('coding-doctrine')
    for (const needle of [
      'Read the file before editing it',
      'Check the exit status of every shell result',
      'only when the user explicitly requests file output or workspace edits',
      'or when the channel requires a file for artifact delivery',
    ])
      expect(t, needle).toContain(needle)
  })

  it('environment.md is a template with the documented placeholders', () => {
    const t = loadPrompt('environment')
    expect(t).toContain(
      'requires that exact path, report it missing relative to cwd without searching elsewhere',
    )
    expect(t).toContain('If the request allows another location, search once by filename under cwd')
    expect(t).toContain('`extraDirectories` authorized in [runtime context] or external paths')
    expect(t).toContain('Do not widen the search to parent directories')
    expect(t).toContain('If no match is found, report the missing path relative to cwd')
    expect(t).not.toContain('Nothing outside that ledger carries over between sessions.')
    expect(t).toContain(
      'History or memory from other sessions reaches you only through context the harness explicitly provides or tools you are authorized to call; do not assume anything else carries over.',
    )
    for (const p of ['{{platform}}', '{{shell}}', '{{agnesVersion}}']) expect(t, p).toContain(p)
    for (const moved of [
      '{{cwd}}',
      '{{slot}}',
      '{{route}}',
      '{{model}}',
      '{{preset}}',
      '{{disclosure}}',
      '{{enforcement}}',
      '{{date}}',
      '{{sessionKey}}',
    ])
      expect(t, moved).not.toContain(moved)
  })

  // The situational facts the model has to be able to state back. Each needle is a fact the harness
  // measures rather than a phrase it likes, so a rewording that drops one is a loss of information.
  it('persona and environment together name the harness and the transcript, and name neither the model nor the cwd', () => {
    const t = `${loadPrompt('persona')}\n${loadPrompt('environment')}`
    for (const needle of ['Agnes Harness', 'append-only event ledger', 'session key stated'])
      expect(t, needle).toContain(needle)
    for (const moved of ['{{model}}', '{{cwd}}']) expect(t, moved).not.toContain(moved)
  })

  it('the tool templates never promise a capability the list does not carry', () => {
    expect(loadPrompt('tools-available')).not.toContain('{{')
    expect(loadPrompt('tools-available')).toContain('Use only tools offered in this request')
    expect(loadPrompt('tools-none')).toContain('You have no tools on this request')
    expect(loadPrompt('tools-none')).not.toContain('{{')
  })
})

describe('prompt rendering', () => {
  it('renders persona with no placeholders standing', () => {
    const text = renderPersona()
    expect(text).toContain(
      'You are Agnes, a general-purpose AI agent developed by Agnes AI and powered by Agnes Harness.',
    )
    expect(text).not.toContain('{{')
  })

  const facts = {
    agnesVersion: '0.1.0',
    platform: 'darwin-arm64',
    shell: 'posix',
  }

  it('fills every environment placeholder, leaving none standing', () => {
    const text = renderEnvironment(facts)
    expect(text).not.toContain('{{')
    for (const v of Object.values(facts)) expect(text, v).toContain(v)
  })

  it('requires offered tools and discovers missing schemas without granting permission', () => {
    const text = renderTools(['read', 'shell'])
    expect(text).toContain('Use only tools offered in this request')
    expect(text).toContain('tool_search if offered, then tool_describe')
    expect(text).toContain('Discovery grants no execution permission.')
    expect(text).toContain('at most one more query with different keywords specific to the action')
    expect(text).toContain('stop searching for it')
    expect(text).toContain('complete independent parts of the request')
    expect(text).toContain('Filesystem, command and network access require the corresponding tools.')
    expect(text).toContain(
      'Put independent calls, such as reads, searches and status checks, in the same response',
    )
    expect(text.split('\n\n').at(-1)).toBe(PROMPT_TEXT['tools-available']?.split('\n\n').at(-1))
    expect(text).not.toContain('- read')
    expect(text).not.toContain('{{')
  })

  it('says there are none rather than saying the (empty) list is complete', () => {
    const text = renderTools([])
    expect(text).toContain('You have no tools on this request')
    expect(text).not.toContain('Use only tools offered in this request')
    expect(text).not.toContain('{{')
  })

  it('substitutes every occurrence, leaves an unknown placeholder alone, and never throws', () => {
    expect(applyVars('{{a}} and {{a}}', { a: 'x' })).toBe('x and x')
    expect(applyVars('{{a}} {{b}}', { a: 'x' })).toBe('x {{b}}')
    expect(applyVars('no placeholders', {})).toBe('no placeholders')
  })

  it('drops a frontmatter block and trailing whitespace, and leaves a body without one intact', () => {
    expect(stripFrontmatter('---\ntitle: x\n---\nbody\n')).toBe('body\n')
    expect(stripFrontmatter('body\n')).toBe('body\n')
    // Unterminated frontmatter is not a frontmatter block; dropping to end of file would silently
    // delete the whole prompt.
    expect(stripFrontmatter('---\ntitle: x\nbody\n')).toBe('---\ntitle: x\nbody\n')
    // A horizontal rule inside the body is not a frontmatter fence.
    expect(stripFrontmatter('body\n---\nmore\n')).toBe('body\n---\nmore\n')
    for (const s of PROMPT_SECTIONS)
      if (s.source === 'file') expect(loadPrompt(s.id), s.id).toBe(loadPrompt(s.id).trimEnd())
  })
})

it('composes deployment persona around plugin sections and makes full replacement explicit', () => {
  expect(() =>
    defaultSystemPrompt.compose({ fullOverride: 'replacement', personaPrefix: 'ambiguous' }, []),
  ).toThrow('conflicts')
  const defaults = defaultSystemPrompt.defaults()
  expect(defaults.find((section) => section.id === 'persona')?.source).toBe('@agnes/code/prompts/persona.md')
  const persona = defaults.find((section) => section.id === 'persona')!.text
  expect(persona).not.toContain('re-read the original request and check each explicit requirement')
  expect(persona).not.toContain('against the actual artifact')
  expect(persona).not.toContain('compare exact content for equality, not just inclusion')
  expect(persona).toContain('Deliverable files contain only the requested content; put caveats in the reply.')
  expect(persona).toContain('complete requested content in the final reply unless the user or channel')
  expect(persona).toContain('asks for an acknowledgement only')
  expect(persona).toContain('use tools to verify counts or formatting')
  expect(persona).toContain('character count for the reply, return only the requested content')
  expect(persona).toContain('Omit unsolicited commentary')
  expect(persona).toContain('reconcile internal contradictions')
  expect(persona).toContain('Do not infer unstated facts')
  expect(persona).toContain('complete the correction yourself')
  const customized = defaultSystemPrompt.compose(
    { personaPrefix: 'opening', personaSuffix: 'closing', replyStyle: 'concise' },
    defaults,
  )
  expect(customized[0]?.text).toBe('opening')
  expect(customized.slice(-2).map((section) => section.text)).toEqual(['closing', 'concise'])
  const direct = {
    id: 'tools-direct',
    order: 124,
    source: '@agnes/code',
    text: loadPrompt('tools-direct'),
  }
  const skills = { id: 'skills', order: 160, source: 'agnes/skills', text: 'call skill_read' }
  const history = {
    id: 'session-query',
    order: 168,
    source: 'agnes/session-query',
    text: 'use session_search',
  }
  const custom = { ...skills, source: 'custom', text: 'deployment instructions' }
  const hooks = [skills, history, custom]
  expect(defaultSystemPrompt.compose({}, hooks)).toEqual(expect.arrayContaining(hooks))
  expect(defaultSystemPrompt.compose({}, [direct, ...hooks])).toEqual([direct, custom])
  expect(defaultSystemPrompt.compose({ fullOverride: 'business persona' }, defaults)).toEqual([
    { id: 'deployment:full-override', order: 100, source: 'profile:system-prompt', text: 'business persona' },
  ])
})
