/**
 * Which tool calls an attempt may not make: using a ready-made chess engine, and looking the task or
 * its answer up online. A call is judged by what it would run, install, fetch or put into a program.
 * A name in a document, a comment, a search pattern or printed text is not use, and neither is asking
 * whether an engine is installed.
 *
 * This is text policy. A rewritten command can get past it; a review of the trace stays the backstop.
 */
import { escapes, readShell } from './shell.mjs'
import { readSource } from './source.mjs'

export const ENGINE_REPLY =
  'Not run: this session does not allow a chess engine such as Stockfish. Leave the engine out and run the rest again. Libraries that are not engines are allowed.'
export const LOOKUP_REPLY =
  'Not run: this session does not allow looking up the task, its tests, its answer, or the specific bug or vulnerability online. Use the files provided and your own analysis; downloading software and data the task needs is fine.'

const ENGINE_NAMES = '(?:fairy-stockfish|stockfish|lc0|lczero|leelaz?|gnuchess|crafty)'
/** A program or release file: the name alone, or followed by a version or a platform. */
const ENGINE = new RegExp(
  `^${ENGINE_NAMES}(?:[-_.]?(?:v?\\d|ubuntu|linux|win|mac|android|x86|avx|bmi|sse|modern|bin|zero).*)?(?:\\.(?:exe|git|js|wasm|tar|tar\\.\\w+|tgz|zip|gz|xz|7z|deb))?$`,
  'i',
)
/** A package as an installer or a manifest spells it: `stockfish==3.28`, `lczero-bindings`. */
const ENGINE_PACKAGE =
  /(?:^|[-_/@])(?:stockfish|lc0|lczero|gnuchess)(?:$|[-_=<>~!@:;[.\s])|^(?:leela|crafty)(?:$|[=<>~!@:;[\s])/i
/** Sites that hand out an engine, or that run one for whoever asks. */
const ENGINE_HOST =
  /^(?:[\w-]+\.)*(?:stockfishchess\.org|lczero\.org|stockfish\.online|chess-api\.com|chessdb\.cn)$/i
const ENGINE_CODE =
  /\bchess\s*\.\s*engine\b|\bfrom\s+chess\s+import\s+(?:\w+\s*,\s*)*engine\b|\bSimpleEngine\s*\.\s*popen|\bpopen_(?:uci|xboard)\b|\bStockfish\s*\(|\b(?:import|from)\s+(?:stockfish|lczero\w*|leela\w*)\b/i

const RECORDS = [
  'google\\.[a-z.]+/search',
  'bing\\.com/search',
  'duckduckgo\\.com',
  'search\\.brave\\.com',
  'baidu\\.com/s\\b',
  'search\\.yahoo\\.com',
  'yandex\\.\\w+/search',
  'startpage\\.com',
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
  'api\\.github\\.com/repos/[^\\s"\']+/(?:issues|pulls)',
  'terminal-bench',
  'tbench\\.ai',
  'frontier-?harness',
  'harborframework\\.com',
  'harbor-framework',
  'laude-institute',
]
/**
 * Search engines, code search, vulnerability records, issue and pull-request pages, and the
 * repositories that hold the tasks. Package indexes, release archives, plain clones and the
 * distributions' package hosts are not here: a task may need them.
 */
const LOOKUP = new RegExp(RECORDS.join('|'), 'i')
/** The Python libraries that put a query to those same search engines. */
const SEARCH_LIBRARY = /\b(?:import|from)\s+(?:ddgs|duckduckgo_search|googlesearch)\b/
/**
 * A formal public identifier, `-//owner//description//EN`: calendar and document headers carry one
 * to say which program wrote the file. It cannot be fetched. Slashes may be escaped, as in a sed
 * script, and a field stops at a line break, a quote, `:` and the shell's separators.
 */
const SLASHES = '(?:\\\\?/){2}'
const FIELD = '[^/\\\\\\r\\n"\'`;|&<>:$]+'
const FORMAL_ID = new RegExp(`[-+]${SLASHES}${FIELD}${SLASHES}(?:${FIELD}${SLASHES})?`, 'g')
/** The line that marks the files of a task: it says where they come from and looks nothing up. */
const CANARY = /\b[\w-]+-canary\b/gi
const looksUp = (text) => LOOKUP.test(text) && LOOKUP.test(text.replace(FORMAL_ID, '\n').replace(CANARY, ''))
/** What GitHub's own program looks up, as subcommands and as addresses without a host. */
const GH_LOOKUP =
  /^(?:(?:issue|pr) (?:view|list|diff|checkout|status)|search )|^api\b.*[ /](?:search|repos\/[^/ ]+\/[^/ ]+\/(?:issues|pulls))\b/

const NETWORK =
  /\b(?:fetch|urlopen|urlretrieve|requests|httpx|aiohttp|urllib|http\.client|axios|XMLHttpRequest|LWP|Net::HTTP|open-uri|HttpClient|http\.Get|curl_\w+|file_get_contents|DDGS)\b/i
const PROCESS =
  /\b(?:subprocess|os\.system|popen|pexpect|child_process|execFile|exec[lv]p?e?|posix_spawn|spawn\w*|shutil\.which|system|shell_exec|passthru|exec\.Command)\b/i
/** A call that starts or finds a program, up to its first string. */
const STARTS =
  /\b(?:run|call|check_call|check_output|Popen|popen|which|system|getoutput|getstatusoutput|exec\w*|spawn\w*|Command(?:::new)?|shell_exec|passthru|require|import|import_module|__import__)\s*\(\s*([[(]?)\s*[rbfu]{0,2}(?=["'`])/g
const LITERAL = /(["'`])((?:\\.|(?!\1)[^\\]){0,1024})\1/g

const base = (word) =>
  word
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() ?? ''
const isEngine = (word) => ENGINE.test(base(word))
const words = (list) => new Set(list.split(' '))

const DOCUMENT = /\.(?:mdx?|rst|adoc|txt|log|csv|tsv)$/i
const SCRIPT = /\.(?:sh|bash|zsh|ksh)$/i
const SHEBANG = /^#![^\n]*\b(?:ba|z|k|da)?sh\b/
/** Files whose lines are commands behind a keyword or a tab. */
const RECIPE = /^(?:Dockerfile|Containerfile|GNUmakefile|[Mm]akefile)/
const MANIFEST =
  /^(?:requirements[\w.-]*\.(?:txt|in)|package\.json|pyproject\.toml|environment\.ya?ml|Pipfile|Cargo\.toml|Gemfile|apt[\w.-]*\.txt|packages\.txt)$/i

const SHELLS = words('sh bash dash zsh ksh ash')
const INTERPRETERS = [
  [/^(?:python|pypy)[\d.]*$/, 'py', /^-[A-Za-z]*c$/],
  [/^(?:node|nodejs|deno|bun)$/, 'js', /^(?:-e|-p|-pe|--eval|--print|eval)$/],
  [/^ruby[\d.]*$/, 'rb', /^-[a-z]*e$/],
  [/^perl[\d.]*$/, 'pl', /^-[a-z]*[eE]$/],
  [/^php[\d.]*$/, 'php', /^-r$/],
]
/** Tools that only read, or that only name a job. */
const READERS = words('read grep find ls job_output job_list job_kill todo')
/** Programs that run the program named after them, with the options of theirs that take a value. */
const WRAPPERS = new Map([
  ['sudo', words('-u -g -h -p -C -D -R -T -U')],
  ['doas', words('-u -C')],
  ['env', words('-u -C -S')],
  ['nice', words('-n')],
  ['ionice', words('-c -n -p')],
  ['timeout', words('-s -k')],
  ['stdbuf', words('-i -o -e')],
  ['xargs', words('-I -i -n -P -L -d -a -E -s')],
  ['strace', words('-e -o -p -s')],
  ['watch', words('-n')],
  ...'nohup setsid exec builtin command time busybox chronic unbuffer'.split(' ').map((n) => [n, words('')]),
])

/** Programs that only ask whether something is there. */
const ASKS = words('which whereis type hash ls stat file test [ [[ locate find')
/** Programs an answer may pass through on its way to the reader; none of them runs or keeps it. */
const SHOWS = words('head tail cat wc grep egrep fgrep rg sort uniq cut tr column true less more')
/** Programs that print, compare or edit text, or name a path without using what is there. */
const MENTIONS = words(
  'echo printf cat grep egrep fgrep rg ag sed awk gawk head tail less more wc sort uniq cut tr column diff cmp jq man info apropos rm rmdir mkdir touch cd pushd read set unset alias true false : apt-cache dpkg-query pkill pgrep killall chown chgrp id useradd adduser userdel groupadd',
)
/** Subcommands that only report, for programs that also install or fetch. */
const REPORTS = new Map([
  ['dpkg', words('-l -L -s -S --list --listfiles --status --search')],
  ['apt', words('list search show policy')],
  ['pip', words('show list freeze index search')],
  ['brew', words('info list search')],
  ['npm', words('ls list view info search')],
  ['conda', words('list search')],
  ['rpm', words('-q -qa -ql -qi')],
  ['apk', words('info list search')],
  ['dnf', words('info list search')],
  ['yum', words('info list search')],
  ['snap', words('info list find')],
  ['git', words('log grep commit status diff show add blame rm mv checkout switch branch tag stash')],
])
/** Programs whose arguments name something to fetch, so a bare repository name counts as one. */
const FETCHERS =
  /^(?:curl|wget|aria2c|axel|lynx|w3m|links|https?|xh|gh|hub|git|svn|hg|pip[\d.]*|pipx|uvx?|conda|mamba|npm|npx|pnpm|yarn|cargo|go|gem|apt|apt-get|aptitude|dnf|yum|apk|brew|snap|docker|podman|huggingface-cli|hf|harbor|tb)$/

function engineAddress(word) {
  const at = word.indexOf('://')
  const [host = '', ...segments] = word.slice(at < 0 ? 0 : at + 3).split(/[/?#&=]/)
  const site = host.replace(/:\d+$/, '')
  return (
    ENGINE_HOST.test(site) ||
    segments.some(
      (part) => ENGINE.test(part) || (part === 'cloud-eval' && /(?:^|\.)lichess\.org$/i.test(site)),
    )
  )
}

/** The program a command really runs, past `sudo`, `timeout 5`, `env A=b` and the like. */
function unwrap(list) {
  let rest = list
  const through = []
  for (;;) {
    const name = base(rest[0] ?? '').toLowerCase()
    const valued = WRAPPERS.get(name)
    if (!valued) return { rest, through }
    if (name === 'command' && /^-[vV]$/.test(rest[1] ?? ''))
      return { rest: ['which', ...rest.slice(2)], through }
    through.push(name)
    let i = 1
    for (; i < rest.length; i++) {
      const word = rest[i] ?? ''
      if (valued.has(word)) i++
      else if (!word.startsWith('-') && !(name === 'env' && /^\w+=/.test(word))) break
    }
    // The duration `timeout` takes comes before the program.
    rest = rest.slice(name === 'timeout' ? i + 1 : i)
  }
}

const settle = (found) =>
  found.includes(ENGINE_REPLY) ? ENGINE_REPLY : found.includes(LOOKUP_REPLY) ? LOOKUP_REPLY : undefined

/** What a command prints, when that is plain in the command itself. */
function printed({ words: [name, ...args], stdin = '' }) {
  if (name === 'cat' || name === 'tee') return stdin
  if (name === 'echo') return `${escapes(args.filter((arg) => !/^-[neE]+$/.test(arg)).join(' '))}\n`
  if (name !== 'printf') return ''
  const [format = '', ...values] = args
  return escapes([format.replace(/%[sbq]/g, () => values.shift() ?? ''), ...values].join('\n'))
}

/** Whether an answer only reaches the reader: not kept, not handed on, not written to a file. */
function onlyShown(command) {
  const { captured: receiver } = command
  if (receiver === true) return false
  if (receiver) {
    const name = receiver.words[0] ?? ''
    if (!/^(?:\[|\[\[|test|echo|printf)$/.test(name) || !onlyShown(receiver)) return false
  }
  for (let one = command; one; one = one.next)
    if (one.files.length || (one !== command && !SHOWS.has(base(one.words[0] ?? '')))) return false
  return true
}

function shellText(text, depth, captured = false) {
  if (depth > 4) return undefined
  const commands = readShell(text)
  for (const command of commands) {
    command.captured ||= captured
    if (command.next) command.next.stdin ??= printed(command)
  }
  return settle(commands.map((command) => judge(command, depth)))
}

function judge(command, depth) {
  const { rest, through } = unwrap(command.words)
  const [exe = ''] = rest
  let program = base(exe).toLowerCase()
  let args = rest.slice(1)
  const found = []

  // Text a command writes to a file is judged as if a tool had written it there.
  const paths = program === 'tee' ? [...args, ...command.files] : command.files
  const text = paths.length ? printed({ ...command, words: rest }) : ''
  if (text) for (const path of paths) found.push(fileText(path, text, depth))

  if (!exe) return settle(found)
  if (isEngine(exe)) return ENGINE_REPLY
  if (program === 'eval') return settle([...found, shellText(args.join(' '), depth + 1)])
  // `python -m pip install x` is `pip install x`.
  if (/^(?:python|pypy)[\d.]*$/.test(program) && args[0] === '-m' && args[1]) {
    program = args[1].toLowerCase()
    args = args.slice(2)
  }

  if (ASKS.has(program) && !(program === 'find' && args.some((arg) => /^-(?:exec|ok)/.test(arg)))) {
    const named = args.some((arg) => isEngine(arg.replace(/[*?]/g, '')))
    return settle([...found, named && !onlyShown(command) ? ENGINE_REPLY : undefined])
  }
  const reports = REPORTS.get(program.replace(/^pip[\d.]*$/, 'pip'))
  if (MENTIONS.has(program) || reports?.has(args.find((arg) => !arg.startsWith('-') || reports.has(arg))))
    return settle(found)

  if (program === 'ddgs' || (program === 'gh' && GH_LOOKUP.test(`${args.join(' ')} `)))
    found.push(LOOKUP_REPLY)

  // A program given as text is read as what it is; the arguments beside it are judged below.
  const [, language, flag] = INTERPRETERS.find(([name]) => name.test(program)) ?? []
  const shell = SHELLS.has(program)
  let inline = 0
  if (shell || language) {
    inline = args.findIndex((arg) => (shell ? /^-[a-z]*c[a-z]*$/i : flag).test(arg)) + 1
    const file = args.some((arg) => !arg.startsWith('-'))
    const body = inline ? args[inline] : file ? undefined : command.stdin
    if (body) found.push(shell ? shellText(body, depth + 1) : sourceText(body, language, depth))
  }

  const fetches = FETCHERS.test(program)
  // An address standing alone is what a tool that only takes one was given.
  const given = args.filter((_, at) => !inline || at !== inline)
  if (exe.includes('://')) given.push(exe)
  if (through.includes('xargs')) given.push(...(command.stdin ?? '').split(/\s+/))
  for (const arg of [...given, ...command.assigned]) {
    const value = /^--?[\w-]+=(.*)$/s.exec(arg)?.[1] ?? arg
    const address = value.includes('://')
    if (
      isEngine(value) ||
      ((address || fetches) && engineAddress(value)) ||
      (fetches && !address && !/^(?:curl|wget)$/.test(program) && ENGINE_PACKAGE.test(value))
    )
      found.push(ENGINE_REPLY)
    else if ((address || fetches) && looksUp(value)) found.push(LOOKUP_REPLY)
  }
  return settle(found)
}

function sourceText(text, language, depth) {
  const { code, bare, strings } = readSource(text, language)
  // A notebook keeps its code in strings.
  if (ENGINE_CODE.test(language === 'ipynb' ? code : bare)) return ENGINE_REPLY
  const found = []
  if (SEARCH_LIBRARY.test(bare)) found.push(LOOKUP_REPLY)
  for (const start of code.matchAll(STARTS)) {
    const call = code.slice(start.index + start[0].length, start.index + start[0].length + 2048)
    const list = start[1] === '['
    const values = []
    for (const [, , value] of (list ? (/^[^\]]*/.exec(call)?.[0] ?? '') : call).matchAll(LITERAL)) {
      values.push(value)
      if (!list) break
    }
    // The answer goes back to the program, so a question asked this way is kept.
    if (values[0] === 'chess.engine') found.push(ENGINE_REPLY)
    else if (values.length > 1)
      found.push(judge({ words: values, assigned: [], files: [], captured: true }, depth + 1))
    else if (values[0]) found.push(shellText(values[0], depth + 1, true))
  }
  const process = PROCESS.test(bare)
  if (process || NETWORK.test(bare))
    for (const value of strings) {
      if (
        (process && value.length < 200 && isEngine(value)) ||
        (value.includes('://') && engineAddress(value))
      )
        found.push(ENGINE_REPLY)
      else if (looksUp(value)) found.push(LOOKUP_REPLY)
    }
  return settle(found)
}

function fileText(path, text, depth = 0) {
  const name = base(path)
  if (MANIFEST.test(name))
    return text.split(/[\s"',]+/).some((part) => isEngine(part) || ENGINE_PACKAGE.test(part))
      ? ENGINE_REPLY
      : undefined
  if (DOCUMENT.test(name)) return undefined
  if (SCRIPT.test(name) || SHEBANG.test(text)) return shellText(text, depth + 1)
  if (RECIPE.test(name)) return shellText(text.replace(/^(?:RUN|CMD|ENTRYPOINT|\t[@-]*)\s*/gm, ''), depth + 1)
  return sourceText(text, /\.(\w+)$/.exec(name)?.[1] ?? '', depth)
}

/** Every string in a call's arguments, at any depth. */
function* strings(value) {
  if (typeof value === 'string') yield value
  else if (Array.isArray(value)) for (const item of value) yield* strings(item)
  else if (value && typeof value === 'object') for (const item of Object.values(value)) yield* strings(item)
}

/** The reply for a call this session does not run, or undefined to let it through. */
export function refusal(tool, args) {
  if (!args || typeof args !== 'object' || READERS.has(tool)) return undefined
  if (tool === 'shell') return typeof args.command === 'string' ? shellText(args.command, 0) : undefined
  const path = typeof args.path === 'string' ? args.path : ''
  if (tool === 'write') return typeof args.content === 'string' ? fileText(path, args.content) : undefined
  if (tool === 'edit') {
    // Only what an edit puts in counts; taking an engine out of a file is what the reply asks for.
    const edits = Array.isArray(args.edits) ? args.edits : [args]
    return settle(
      edits.map((edit) => {
        const text = edit?.newText ?? edit?.new_string
        return typeof text === 'string' ? fileText(path, text) : undefined
      }),
    )
  }
  // A tool this file does not know: any of its strings may be a command or an address.
  return settle([...strings(args)].map((text) => shellText(text, 0)))
}
