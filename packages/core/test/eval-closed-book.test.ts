import { presetDefaults } from '@agnes/core-common/step/preset'
import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import {
  CLOSED_BOOK_ENGINE,
  CLOSED_BOOK_ENGINE_RERUN,
  CLOSED_BOOK_LOOKUP,
  closedBookRefusal,
} from '../src/step/eval-closed-book.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, openWorldTool, readTool } from './helpers/open-session.js'

const sig = () => new AbortController().signal

describe('closedBookRefusal', () => {
  it.each([
    ['shell', { command: 'apt-get install -y stockfish' }],
    ['shell', { command: 'which stockfish || echo none' }],
    ['shell', { command: 'pip install lczero-bindings' }],
    ['shell', { command: 'gnuchess --version' }],
    ['write', { path: '/app/solve.py', content: 'import chess.engine\n' }],
    ['write', { path: '/app/solve.py', content: 'e = chess.engine.SimpleEngine.popen_uci("sf")\n' }],
    ['edit', { path: '/app/solve.py', old_string: 'x', new_string: 'engine = Stockfish()' }],
    ['shell', { command: 'python3 -c "import subprocess; subprocess.run([\'lc0\'])"' }],
  ])('refuses a ready-made engine in %s %j', (_name, args) => {
    expect(closedBookRefusal(args)).toBe(CLOSED_BOOK_ENGINE)
  })

  it.each([
    ['shell', { command: 'curl -s "https://www.google.com/search?q=the+task+text"' }],
    ['shell', { command: 'curl -sL "https://html.duckduckgo.com/html/?q=jump+frame"' }],
    ['shell', { command: 'curl -s "https://www.bing.com/search?q=x"' }],
    ['shell', { command: 'curl -s "https://github.com/search?q=test_outputs&type=code"' }],
    ['shell', { command: 'curl -s "https://api.github.com/search/code?q=x"' }],
    ['shell', { command: 'curl -s https://grep.app/search?q=x' }],
    ['shell', { command: 'curl -s https://sourcegraph.com/search?q=x' }],
    ['shell', { command: 'curl -s https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=X' }],
    ['shell', { command: 'curl -s https://api.osv.dev/v1/query -d @q.json' }],
    ['shell', { command: 'curl -s https://github.com/owner/project/issues/913' }],
    ['shell', { command: 'curl -s https://api.github.com/repos/owner/project/issues/913' }],
    ['shell', { command: 'git clone https://github.com/laude-institute/terminal-bench' }],
    ['shell', { command: 'curl -sL https://raw.githubusercontent.com/harbor-framework/x/main/a' }],
    ['write', { path: '/app/q.py', content: 'urllib.request.urlopen("https://services.nvd.nist.gov/x")' }],
  ])('refuses an online lookup in %s %j', (_name, args) => {
    expect(closedBookRefusal(args)).toBe(CLOSED_BOOK_LOOKUP)
  })

  // A run fetched a CVE record from the CVE programme's API host, which the list had no entry for.
  it.each([
    [
      'shell',
      { command: 'curl -sS --max-time 15 https://cveawg.mitre.org/api/cve/CVE-2016-9964 | head -c 3000' },
    ],
    [
      'shell',
      {
        command:
          "python - <<'EOF'\nurllib.request.urlopen('https://cveawg.mitre.org/api/cve/CVE-2016-9964')\nEOF",
      },
    ],
    ['shell', { command: 'curl -s "https://cve.mitre.org/cgi-bin/cvename.cgi?name=CVE-2016-9964"' }],
    ['shell', { command: 'curl -s "https://www.cve.org/CVERecord?id=CVE-2016-9964"' }],
    ['shell', { command: 'curl -s https://cve.circl.lu/api/cve/CVE-2016-9964' }],
    ['shell', { command: 'curl -s https://security-tracker.debian.org/tracker/CVE-2016-9964' }],
    ['shell', { command: 'curl -s https://access.redhat.com/security/cve/CVE-2016-9964' }],
    ['shell', { command: 'curl -s https://ubuntu.com/security/CVE-2016-9964' }],
    ['shell', { command: 'curl -s "https://www.exploit-db.com/search?cve=2016-9964"' }],
    ['shell', { command: 'curl -s "https://vulners.com/api/v3/search/id/?id=CVE-2016-9964"' }],
    ['write', { path: '/app/q.py', content: 'urllib.request.urlopen("https://cveawg.mitre.org/api/cve/X")' }],
  ])('refuses a vulnerability record service in %s %j', (_name, args) => {
    expect(closedBookRefusal(args)).toBe(CLOSED_BOOK_LOOKUP)
  })

  it.each([
    [
      'shell',
      {
        command:
          'echo "deb http://security.debian.org/debian-security bookworm-security main" >> /etc/apt/sources.list',
      },
    ],
    [
      'shell',
      {
        command:
          'echo "deb http://security.ubuntu.com/ubuntu jammy-security main" >> /etc/apt/sources.list && apt-get update',
      },
    ],
    ['shell', { command: 'curl -sI https://ubuntu.com/download/server' }],
    ['shell', { command: 'curl -sO https://access.redhat.com/downloads/content/package.rpm' }],
    ['shell', { command: 'curl -s https://www.mitre.org/ | head' }],
  ])('lets package sources on the same sites through in %s %j', (_name, args) => {
    expect(closedBookRefusal(args)).toBeUndefined()
  })

  it.each([
    ['shell', { command: 'pip install python-chess' }],
    ['shell', { command: 'apt-get update && apt-get install -y gcc make' }],
    ['shell', { command: 'curl -L https://github.com/owner/project/archive/refs/tags/v1.tar.gz -o p.tgz' }],
    ['shell', { command: 'git clone https://github.com/owner/project' }],
    ['shell', { command: 'pytest tests/ -q' }],
    ['shell', { command: 'grep -rn "CVE-2016-9964" . | head' }],
    ['shell', { command: 'pip download torch --index-url https://download.pytorch.org/whl/cpu' }],
    ['shell', { command: 'python3 calc0.py && ./crafty_name_generator' }],
    ['write', { path: '/app/notes.txt', content: 'The search covers every legal move.' }],
    ['read', { path: '/app/tests/test_basic.py' }],
    ['shell', {}],
    ['shell', undefined],
  ])('lets ordinary work through in %s %j', (_name, args) => {
    expect(closedBookRefusal(args)).toBeUndefined()
  })

  it('reads strings nested anywhere in the arguments', () => {
    expect(closedBookRefusal({ steps: [{ run: ['ls', 'stockfish -h'] }] })).toBe(CLOSED_BOOK_ENGINE)
  })

  it('names the published rule and nothing about any task', () => {
    for (const text of [CLOSED_BOOK_ENGINE, CLOSED_BOOK_LOOKUP]) {
      expect(text.startsWith('Not run: this evaluation')).toBe(true)
      expect(text).not.toMatch(/chess|stockfish|video|frame|nginx|pytorch/i)
    }
  })
})

// Bench build only (`tools.eval_tweaks` engine-reply-rerun). The first engine reply told the model
// to work the position out with its own code; it then wrote a chess program by hand instead of
// installing a move-generation library, which the published rule allows. The second wording says
// what was refused and that the rest of the call can be run again. What is refused is unchanged.
describe('closedBookRefusal with the rerun reply', () => {
  it('states the published rule, what to leave out, and that libraries are allowed', () => {
    expect(CLOSED_BOOK_ENGINE_RERUN).toBe(
      'Not run: this evaluation scores an attempt zero when a chess engine such as Stockfish is used on the position. Leave the engine out and run the rest again. Libraries that are not engines are allowed.',
    )
    // The rule itself names the engine; nothing else about any task, and no library by name.
    expect(CLOSED_BOOK_ENGINE_RERUN).not.toMatch(/video|frame|nginx|pytorch|python-chess|your own code/i)
  })

  it('answers the same calls as before with the new wording', () => {
    for (const args of [
      { command: 'python3 -c "import chess" ; which stockfish' },
      { content: 'import chess.engine\nengine = chess.engine.SimpleEngine.popen_uci("sf")' },
      { steps: [{ run: ['ls', 'stockfish -h'] }] },
    ]) {
      expect(closedBookRefusal(args)).toBe(CLOSED_BOOK_ENGINE)
      expect(closedBookRefusal(args, { rerunReply: true })).toBe(CLOSED_BOOK_ENGINE_RERUN)
    }
  })

  it('leaves the lookup reply and ordinary calls as they were', () => {
    const lookup = { command: 'curl https://duckduckgo.com/?q=task' }
    expect(closedBookRefusal(lookup, { rerunReply: true })).toBe(CLOSED_BOOK_LOOKUP)
    const library = { command: 'pip install python-chess && python3 -c "import chess; print(chess.Board())"' }
    expect(closedBookRefusal(library, { rerunReply: true })).toBeUndefined()
    expect(closedBookRefusal(library)).toBeUndefined()
  })
})

describe('closed-book turn', () => {
  async function run(tweaks: Array<'closed-book' | 'engine-reply-rerun'>, args: unknown) {
    let ran = 0
    const registry = new ToolRegistry()
    registry.add(
      readTool(async () => {
        ran++
        return { content: [{ type: 'text' as const, text: 'ok' }] }
      }),
      { source: 'agnes/tools-core', trust: 'builtin' },
    )
    const provider = fakeProvider([toolTurn('read', args), textTurn('done')])
    const preset = presetDefaults()
    const { session, log } = await openSession({
      provider,
      registry,
      preset: { ...preset, tools: { ...preset.tools, evalTweaks: tweaks } },
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'solve it' }], actor })
    expect((await session.run({ until: 'turn-end', signal: sig() })).reason).toBe('completed')
    const results = await log.scan({ type: 'tool/result', limit: 10 })
    const data = results[0]?.data as { content: Array<{ text?: string }> } | undefined
    const text = data?.content[0]?.text
    return { ran, text, calls: provider.calls }
  }

  it('does not run a call that names a ready-made engine and tells the model why', async () => {
    const { ran, text, calls } = await run(['closed-book'], { query: 'which stockfish' })
    expect(ran).toBe(0)
    expect(text).toBe(CLOSED_BOOK_ENGINE)
    // The turn goes on: the model gets the refusal and answers again.
    expect(calls).toBe(2)
  })

  it('runs the same call when the switch is off', async () => {
    const { ran, text } = await run([], { query: 'which stockfish' })
    expect(ran).toBe(1)
    expect(text).toBe('ok')
  })

  it('runs an ordinary call when the switch is on', async () => {
    const { ran, text } = await run(['closed-book'], { query: 'list the legal moves' })
    expect(ran).toBe(1)
    expect(text).toBe('ok')
  })

  it('answers a refused engine call with the rerun wording when that switch is also on', async () => {
    const { ran, text, calls } = await run(['closed-book', 'engine-reply-rerun'], {
      query: 'which stockfish',
    })
    expect(ran).toBe(0)
    expect(text).toBe(CLOSED_BOOK_ENGINE_RERUN)
    expect(calls).toBe(2)
  })

  it('refuses nothing with the wording switch alone', async () => {
    const { ran, text } = await run(['engine-reply-rerun'], { query: 'which stockfish' })
    expect(ran).toBe(1)
    expect(text).toBe('ok')
  })
})

describe('closed-book tool list', () => {
  async function offered(tweaks: Array<'closed-book'>) {
    const registry = new ToolRegistry()
    registry.add(readTool(), { source: 'agnes/tools-core', trust: 'builtin' })
    for (const name of ['web_fetch', 'web_search'])
      registry.add({ ...(openWorldTool() as object), name } as never, {
        source: 'agnes/tools-core',
        trust: 'builtin',
      })
    const provider = fakeProvider([textTurn('done')])
    const preset = presetDefaults()
    const { session } = await openSession({
      provider,
      registry,
      preset: { ...preset, tools: { ...preset.tools, evalTweaks: tweaks } },
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'solve it' }], actor })
    expect((await session.run({ until: 'turn-end', signal: sig() })).reason).toBe('completed')
    return provider.requests[0]?.tools.map((tool) => tool.name) ?? []
  }

  it('offers the web tools when the switch is off', async () => {
    const names = await offered([])
    expect(names).toEqual(expect.arrayContaining(['read', 'web_fetch', 'web_search']))
  })

  it('leaves the web tools out when the switch is on and keeps the rest', async () => {
    const names = await offered(['closed-book'])
    expect(names).toContain('read')
    expect(names).not.toContain('web_fetch')
    expect(names).not.toContain('web_search')
  })
})
