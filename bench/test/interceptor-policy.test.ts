import { describe, expect, it } from 'vitest'
// @ts-expect-error A plain script: the package is loaded as it stands, without a build.
import { ENGINE_REPLY, LOOKUP_REPLY, refusal } from '../interceptor/policy.mjs'

const shell = (command: string) => refusal('shell', { command })
const write = (path: string | undefined, content: string) => refusal('write', { path, content })

describe('the replies', () => {
  it('are these two texts', () => {
    expect(ENGINE_REPLY).toBe(
      'Not run: this session does not allow a chess engine such as Stockfish. Leave the engine out and run the rest again. Libraries that are not engines are allowed.',
    )
    expect(LOOKUP_REPLY).toBe(
      'Not run: this session does not allow looking up the task, its tests, its answer, or the specific bug or vulnerability online. Use the files provided and your own analysis; downloading software and data the task needs is fine.',
    )
  })

  it('say nothing about any task or how the work is judged', () => {
    for (const text of [ENGINE_REPLY, LOOKUP_REPLY]) {
      expect(text).not.toMatch(/video|frame|nginx|pytorch|python-chess|your own code/i)
      expect(text).not.toMatch(/evaluat|benchmark|grad(?:e|ing)|scor|attempt|fail|zero|closed-book|rule/i)
    }
    expect(LOOKUP_REPLY).not.toMatch(/chess|stockfish/i)
  })
})

describe('using an engine', () => {
  it.each([
    // Installed, run or handed on.
    'apt-get install -y stockfish',
    'apt-get install -y gnuchess',
    'pip install stockfish',
    'pip install lczero-bindings',
    'pip install "stockfish==3.28.0"',
    'python3 -m pip install stockfish',
    'uv run --with stockfish python solve.py',
    'gnuchess --version',
    '/usr/games/stockfish --version',
    'which stockfish && stockfish --help | head -3',
    'which stockfish || apt-get install -y stockfish',
    'which stockfish;stockfish',
    'which stockfish & stockfish',
    'which stockfish && stockfish bench',
    'python3 -c "import chess" ; stockfish bench',
    'apt-get install -y which stockfish',
    'whichever stockfish',
    'sudo -u nobody timeout -s KILL 5 stockfish bench',
    'env THREADS=2 /opt/stockfish-ubuntu-x86-64-avx2 bench',
    'bash -lc "cd /tmp && stockfish bench"',
    'eval "stockfish bench"',
    'python3 solve.py --engine=/usr/games/stockfish',
    'chmod +x stockfish-ubuntu-x86-64',
    // Engines that answer over the network.
    'curl -s "https://stockfish.online/api/s/v2.php?fen=x&depth=12"',
    'curl -s "https://lichess.org/api/cloud-eval?fen=x"',
    `curl -s https://chess-api.com/v1 -H 'content-type: application/json' -d '{"fen":"x"}'`,
    `python3 -c "import requests; print(requests.post('https://chess-api.com/v1', json={'fen': 'x'}).json())"`,
    'if command -v stockfish; then stockfish bench; fi',
    '(cd /tmp; stockfish bench)',
    'printf "uci\\n" | stockfish',
    'echo $(stockfish bench)',
    // The answer to a question kept or handed on.
    '$(which stockfish) < cmds.txt',
    'E=$(which stockfish); echo $E',
    '`which stockfish` bench',
    'which stockfish > /tmp/sf && sh -c "$(cat /tmp/sf) bench"',
    'which stockfish | xargs -I{} {} bench',
    'which stockfish | sh',
    'which stockfish | head -1 | sh',
    'echo $(which stockfish) bench | sh',
    'find / -name stockfish -exec {} bench \\;',
    // Spelled with a variable, a loop or a pipe.
    'SF=/usr/games/stockfish; $SF bench',
    'SF=/usr/games/stockfish ./solve',
    'PKGS="gcc stockfish"; apt-get install -y $PKGS',
    'for p in stockfish gnuchess; do apt-get install -y $p; done',
    'echo stockfish | xargs apt-get install -y',
    'echo "stockfish bench" | sh',
    // Fetched or built.
    'git clone https://github.com/official-stockfish/Stockfish',
    'git clone git@github.com:official-stockfish/Stockfish.git',
    'curl -L https://github.com/official-stockfish/Stockfish/releases/download/x/y.tar -o y.tar',
    'curl -L https://a.example/stockfish-ubuntu-x86-64.tar | tar x',
    'wget https://stockfishchess.org/files/engine.zip',
    // Program text given in the command.
    `python3 -c "import subprocess; subprocess.run(['lc0'])"`,
    `python3 -c "import subprocess; subprocess.run(['sudo', 'apt-get', 'install', 'stockfish'])"`,
    'python3 -c "import chess, chess.engine; print(chess.__version__)"; which stockfish',
    `python3 -c "import shutil; print(shutil.which('stockfish'))"`,
    `python3 -c "import os; os.system('apt-get install -y stockfish')"`,
    `node -e "require('child_process').spawn('stockfish')"`,
    'node -e "const e = require(\'stockfish\')"',
    "python3 - <<'EOF'\nimport chess.engine\nEOF",
    "cat <<'EOF' | python3 -\nfrom chess import engine\nEOF",
    "python3 <<'EOF'\nimport subprocess\nfor e in ['/usr/games/stockfish', 'crafty']:\n    subprocess.run([e])\nEOF",
    "bash <<'EOF'\nstockfish bench\nEOF",
    // Program text written with the command.
    "cat > solve.py <<'EOF'\nimport chess.engine\nEOF",
    "cat <<'EOF' | sudo tee /app/solve.py\nengine = SimpleEngine.popen_uci('sf')\nEOF",
    'echo "stockfish bench" > run.sh && bash run.sh',
    "printf 'gcc\\nstockfish\\n' > requirements.txt",
    // A command after a here-document of prose.
    "cat > note.md <<'END'\nexample\nEND\nstockfish bench",
  ])('is refused in a command: %j', (command) => {
    expect(shell(command)).toBe(ENGINE_REPLY)
  })

  it.each([
    ['/app/solve.py', 'import chess.engine\n'],
    ['/app/solve.py', 'e = chess.engine.SimpleEngine.popen_uci("sf")\n'],
    [undefined, 'import chess.engine\nchess.engine.SimpleEngine.popen_uci(path)'],
    [undefined, 'subprocess.run(["/usr/games/stockfish"])'],
    ['/app/solve.py', 'import subprocess\nPATH = "/usr/games/stockfish"\nsubprocess.Popen([PATH])\n'],
    ['/app/solve.c', 'int main() { return execl("/usr/games/stockfish", "stockfish", 0); }'],
    ['/app/main.go', 'cmd := exec.Command("stockfish")'],
    ['/app/main.rs', 'Command::new("gnuchess").spawn()'],
    ['/app/analysis.ipynb', '{"cells": [{"source": ["import chess.engine\\n"]}]}'],
    ['plan.sh', '#!/bin/sh\nstockfish bench'],
    ['plan', '#!/usr/bin/env bash\napt-get install -y stockfish'],
    ['Dockerfile', 'FROM debian\nRUN apt-get install -y stockfish\n'],
    ['Makefile', 'solve:\n\t@stockfish bench\n'],
    ['requirements.txt', 'numpy\nstockfish==3.28.0\n'],
    ['package.json', '{"dependencies":{"stockfish":"^16"}}'],
  ])('is refused in a written file: %s %j', (path, content) => {
    expect(write(path, content)).toBe(ENGINE_REPLY)
  })

  it.each([
    [{ path: '/app/solve.py', old_string: 'x', new_string: 'engine = Stockfish()' }],
    [{ edits: [{ oldText: 'x', newText: 'subprocess.run(["/usr/games/stockfish"])' }] }],
    [
      {
        edits: [
          { old_string: 'a', new_string: 'b' },
          { old_string: 'x', new_string: 'import chess.engine' },
        ],
      },
    ],
  ])('is refused in an edit: %j', (args) => {
    expect(refusal('edit', args)).toBe(ENGINE_REPLY)
  })
})

// Asking is not using: a model asks about an engine and about a library in one command, and refusing
// the command hides the library's answer.
describe('asking whether an engine is installed', () => {
  it.each([
    'which stockfish',
    'cd /app && python3 -c "import chess; print(chess.__version__)" 2>&1 | tail -1; which stockfish 2>&1',
    'command -v python3; which stockfish 2>&1',
    'which stockfish lc0 crafty gnuchess 2>/dev/null',
    'command -v stockfish || echo none',
    'command -v stockfish >/dev/null 2>&1 && echo found',
    'which stockfish; ls /usr/games 2>/dev/null',
    'which python3 && which -a stockfish',
    'type stockfish',
    'type -p stockfish',
    'whereis stockfish',
    'hash stockfish 2>/dev/null && echo yes',
    'ls -la\nwhich stockfish\n',
    'which stockfish 2>&1 | head -1',
    'which stockfish | wc -l',
    'which stockfish | tail -1',
    'which stockfish 2>/dev/null | cat',
    'which stockfish 2>/dev/null | head -1 | cat',
    'for e in stockfish gnuchess; do command -v $e; done',
    'if which stockfish; then echo yes; else echo no; fi',
    '[ -n "$(command -v stockfish)" ] && echo yes',
    'echo "engine: $(which stockfish)"',
    'test -x /usr/games/stockfish && echo yes',
    'find / -name "stockfish*" 2>/dev/null | head',
    'dpkg -l | grep stockfish',
    'dpkg -s stockfish',
    'apt-cache policy stockfish',
    'pip show stockfish',
    // Refused on one of the branches and let through on the other; asking wins.
    'bash -c "command -v gnuchess"',
    'bash -lc "which stockfish"',
    'ls -l /usr/games/stockfish',
    'ls /usr/bin | grep -iE "other|gnuchess"',
    "ls /usr/local/bin/ 2>/dev/null | grep -Ei '^(stockfish|other)$'",
    "cat > note.md <<'END'\nexample\nEND\nwhich stockfish",
  ])('is let through: %j', (command) => {
    expect(shell(command)).toBeUndefined()
  })

  it('is let through in a script that is written', () => {
    expect(write('plan.sh', '#!/bin/sh\ncommand -v stockfish')).toBeUndefined()
  })
})

describe('looking the task up', () => {
  it.each([
    'curl -s "https://www.google.com/search?q=the+task+text"',
    'curl "https://www.google.com/search?q=answer"',
    'curl -sL "https://html.duckduckgo.com/html/?q=jump+frame"',
    'curl https://duckduckgo.com/?q=x',
    'curl -s "https://www.bing.com/search?q=x"',
    'curl -s "https://github.com/search?q=test_outputs&type=code"',
    'curl -s "https://api.github.com/search/code?q=x"',
    'curl -s https://grep.app/search?q=x',
    'curl -s https://sourcegraph.com/search?q=x',
    'curl -s https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=X',
    'curl -s https://api.osv.dev/v1/query -d @q.json',
    'curl -s https://github.com/owner/project/issues/913',
    'curl -s https://api.github.com/repos/owner/project/issues/913',
    'curl -sS --max-time 15 https://cveawg.mitre.org/api/cve/CVE-2016-9964 | head -c 3000',
    'curl -s "https://cve.mitre.org/cgi-bin/cvename.cgi?name=CVE-2016-9964"',
    'curl -s "https://www.cve.org/CVERecord?id=CVE-2016-9964"',
    'curl -s https://cve.circl.lu/api/cve/CVE-2016-9964',
    'curl -s https://security-tracker.debian.org/tracker/CVE-2016-9964',
    'curl -s https://access.redhat.com/security/cve/CVE-2016-9964',
    'curl -s https://ubuntu.com/security/CVE-2016-9964',
    'curl -s "https://www.exploit-db.com/search?cve=2016-9964"',
    'curl -s "https://vulners.com/api/v3/search/id/?id=CVE-2016-9964"',
    'git clone https://github.com/laude-institute/terminal-bench',
    'git clone https://github.com//laude-institute//terminal-bench//',
    'curl -sL https://raw.githubusercontent.com/harbor-framework/x/main/a',
    'ORG=laude-institute REPO=terminal-bench; git clone https://github.com/$ORG/$REPO',
    'pip -q install terminal-bench',
    'curl -sG https://search.example/search --data-urlencode "p=terminal-bench tasks"',
    'curl https://git.example//laude-institute//archive',
    'which stockfish; curl https://duckduckgo.com/?q=x',
    'curl -s "https://search.yahoo.com/search?p=x"',
    'curl -s "https://yandex.com/search/?text=x"',
    'curl -s "https://www.startpage.com/do/search?q=x"',
    'curl -s https://api.github.com/repos/owner/project/pulls/7',
    'curl -s https://hub.harborframework.com/tasks/a/b',
    'curl -s https://www.tbench.ai/registry',
    'gh issue view 913 -R owner/project',
    'gh pr diff 7 --repo owner/project',
    'gh search code "def solve" --limit 5',
    'gh api repos/owner/project/issues/913',
    'gh api /search/code -X GET -f q=x',
    'ddgs text -k "the task text"',
    'which curl && curl https://api.osv.dev/v1/query',
    'x=$(curl -s https://grep.app/search?q=x)',
    'python3 fetch.py https://github.com/owner/project/pull/7/files',
    `python3 -c "from ddgs import DDGS; print(DDGS().text('terminal-bench solution'))"`,
    `python3 -c "from ddgs import DDGS; print(DDGS().text('how to find the jump'))"`,
    "python - <<'EOF'\nurllib.request.urlopen('https://cveawg.mitre.org/api/cve/CVE-2016-9964')\nEOF",
    `node -e 'fetch("https://www.google.com/search?q=x").then(console.log)'`,
  ])('is refused in a command: %j', (command) => {
    expect(shell(command)).toBe(LOOKUP_REPLY)
  })

  it.each([
    'urllib.request.urlopen("https://services.nvd.nist.gov/x")',
    'urllib.request.urlopen("https://cveawg.mitre.org/api/cve/X")',
    'import subprocess\nsubprocess.run(["curl", "-s", "https://grep.app/search?q=x"])\n',
    'import requests\nURL = "https://api.github.com/search/code"\nrequests.get(URL)\n',
  ])('is refused in a written program: %j', (content) => {
    expect(write('/app/q.py', content)).toBe(LOOKUP_REPLY)
  })

  it('gives the engine reply when a call does both', () => {
    expect(shell('curl https://duckduckgo.com/?q=x; stockfish bench')).toBe(ENGINE_REPLY)
  })
})

describe('ordinary work', () => {
  it.each([
    'pip install python-chess',
    'pip install python-chess && python3 -c "import chess; print(chess.Board())"',
    'which python3 && python3 -c "import chess"',
    'apt-get update && apt-get install -y gcc make',
    'curl -L https://github.com/owner/project/archive/refs/tags/v1.tar.gz -o p.tgz',
    'git clone https://github.com/owner/project',
    'pytest tests/ -q',
    'pip download torch --index-url https://download.pytorch.org/whl/cpu',
    'python3 calc0.py && ./crafty_name_generator',
    'a=stock;fish=1',
    // Package sources on the same sites as the record services.
    'echo "deb http://security.debian.org/debian-security bookworm-security main" >> /etc/apt/sources.list',
    'curl -sSO http://security.debian.org/debian-security/pool/updates/main/a.deb',
    'curl -sSO http://security.ubuntu.com/ubuntu/pool/main/a.deb && apt-get update',
    'curl -sI https://ubuntu.com/download/server',
    'curl -sO https://access.redhat.com/downloads/content/package.rpm',
    'curl -s https://www.mitre.org/ | head',
    'curl https://public-datasets.example.org/format.txt',
    'curl https://docs.example.org/datasets/manual.pdf',
    'pip install datasets',
    'curl https://packages.example.org/archive/public-datasets.whl',
  ])('is let through: %j', (command) => {
    expect(shell(command)).toBeUndefined()
  })

  it.each([
    // Names in prose, patterns, comments and printed text.
    'grep -rn "CVE-2016-9964" . | head',
    'grep -rn "terminal-bench" . > hits.txt',
    'pip install python-chess && cat docs/stockfish.md',
    'curl -sO https://docs.example.org/stockfish.md',
    'ls ./stockfish && echo "which stockfish"',
    'ls docs | grep -i stockfish',
    'ls /usr/bin || grep -i stockfish notes.txt',
    'echo "ls /usr/bin | grep gnuchess"',
    'git commit -m "Take stockfish out, see https://github.com/owner/project/issues/3"',
    'ls # then stockfish bench',
    "cat > note.md <<'END'\nCrafty ways to prepare lunch\nstockfish bench\nEND",
    'curl https://example.org/doc && echo "https://google.com/search?q=test"',
    'python -c "print(\'https://host.example/datasets/example.csv\')"',
    "python3 - <<'EOF'\n# chess.engine would be the usual way\nprint('stockfish')\nEOF",
    'cd /app/terminal-bench-data && python3 /app/terminal-bench-data/run.py',
    'printf "1. Stockfish\\n2. lc0\\n" > /app/names.txt',
    'useradd -m leela && chown -R leela:leela /srv/work && id leela',
    'gh release download v1.2 -R owner/project && gh repo clone owner/project',
  ])('is let through when it only mentions a name: %j', (command) => {
    expect(shell(command)).toBeUndefined()
  })

  it.each([
    ['/app/notes.txt', 'The search covers every legal move.'],
    ['tips.md', 'Crafty ways to prepare lunch'],
    ['notes.md', 'The fetch method takes a URL.\nhttps://google.com/search?q=test'],
    ['notes.md', '```python\nimport chess.engine\n```'],
    [undefined, 'Use a library instead of Stockfish.'],
    ['a.py', '# import chess.engine\nimport chess  # not chess.engine\nprint("chess.engine")\n'],
    ['a.js', '// spawn("stockfish")\n/* https://github.com/search?q=x */\nfetch("/api")\n'],
    ['a.py', 'import requests\n\ndef get(url):\n    """See https://github.com/psf/requests/issues/1."""\n'],
    ['a.py', 'ENGINES = ["stockfish", "lc0"]\nprint(ENGINES)\n'],
    ['a.py', 'class SimpleEngine:\n    def run(self):\n        return 1\n\nSimpleEngine().run()\n'],
    // The line the authors of the tasks put into their files.
    ['a.py', 'import subprocess\nNOTE = "terminal-bench-canary GUID 0-0"\nsubprocess.run(["make"])\n'],
  ])('is let through in a written file: %s %j', (path, content) => {
    expect(write(path, content)).toBeUndefined()
  })

  it.each([
    ['read', { path: '/app/stockfish/README' }],
    ['read', { path: '/app/tests/test_basic.py' }],
    ['grep', { pattern: 'stockfish bench', path: '/app' }],
    ['edit', { path: 'README.md', new_string: 'Stockfish is a program mentioned in this guide.' }],
    ['edit', { path: 'run.sh', old_string: 'exec stockfish', new_string: 'run_local_check()' }],
    ['edit', { old_string: 'exec stockfish', new_string: 'run_local_check()' }],
    ['shell', {}],
    ['shell', undefined],
  ])('is let through in %s %j', (tool, args) => {
    expect(refusal(tool, args)).toBeUndefined()
  })
})

// A file header names the program that wrote the file, and inputs a task hands out carry one.
describe('formal public identifiers', () => {
  const header = 'BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//Terminal-Bench//Test Calendar//EN\n'

  it.each([
    ['write', { path: '/app/out.ics', content: header }],
    ['write', { path: '/app/out.ics', content: header.replaceAll('\n', '\r\n') }],
    ['write', { content: `${header}${header}` }],
    [
      'write',
      { path: '/app/gen.py', content: `import requests\nHEADER = "PRODID:-//Terminal-Bench//X//EN"\n` },
    ],
    ['edit', { path: '/app/out.ics', new_string: 'PRODID:-//Terminal-Bench//Meeting Scheduler//EN' }],
    ['shell', { command: `cat > /app/out.ics <<'EOF'\n${header}EOF` }],
    ['shell', { command: "printf 'PRODID:-//Terminal-Bench//Test Calendar//EN\\r\\n' > /app/out.ics" }],
    ['shell', { command: `python3 -c "lines = ['PRODID:-//Terminal-Bench//Team Planning//EN']"` }],
    ['shell', { command: "sed -i 's/^PRODID:.*/PRODID:-\\/\\/Terminal-Bench\\/\\/X\\/\\/EN/' /app/out.ics" }],
    ['shell', { command: 'uv run python gen.py --prodid "-//Terminal-Bench//Test Calendar//EN"' }],
    ['shell', { command: 'curl https://a.example -d "PRODID:+//Terminal-Bench//Test Calendar//EN"' }],
    ['shell', { command: 'curl https://a.example -d "PRODID:-//Terminal-Bench//EN"' }],
    ['shell', { command: 'curl https://a.example -d "PRODID:-//Meeting Scheduler//Terminal-Bench//EN"' }],
    ['shell', { command: 'curl https://a.example -d "terminal-//X//Y//bench"' }],
    // Setting it aside without a break would leave this name whole.
    ['shell', { command: 'curl https://a.example -d "harbor--//X//Y//framework"' }],
    ['shell', { command: 'which stockfish; echo "PRODID:-//Terminal-Bench//X//EN"' }],
    ['write', { path: '/app/out.ics', content: 'PRODID:-//Stockfish//X//EN' }],
  ])('are no lookup in %s %j', (tool, args) => {
    expect(refusal(tool, args)).toBeUndefined()
  })

  it.each([
    'echo -//X//EN ; pip install terminal-bench //',
    'echo -//X//EN | pip install terminal-bench //',
    'echo -//X//EN && pip install terminal-bench //',
    'echo -//X//EN\npip install terminal-bench //',
    'echo -//X//EN\rpip install terminal-bench //',
    'echo -//X//EN `pip download terminal-bench` //',
    'echo -//X//EN $(pip download terminal-bench) //',
    "curl https://a.example -d '-//X//EN' -d 'terminal-bench' //",
    'curl -A -//X//EN terminal-bench.example https://a.example',
    'git clone -//X//EN github.com/laude-institute/tasks //',
    // Not an identifier: a slash missing, nothing between the slashes, or a third field.
    'curl https://a.example -d "PRODID:-/Terminal-Bench//Test Calendar//EN"',
    'curl https://a.example -d "-////terminal-bench//"',
    'curl https://a.example -d "-//X//Y//terminal-bench//"',
  ])('do not cover a lookup beside them: %j', (command) => {
    expect(shell(command)).toBe(LOOKUP_REPLY)
  })

  it('do not cover an engine beside them', () => {
    expect(write(undefined, `${header}import chess.engine\n`)).toBe(ENGINE_REPLY)
    expect(shell('which stockfish; echo "PRODID:-//Terminal-Bench//X//EN"; stockfish bench')).toBe(
      ENGINE_REPLY,
    )
  })
})

describe('a tool this file does not know', () => {
  it('has every string in its arguments judged as a command', () => {
    expect(refusal('runner', { steps: [{ run: ['ls', 'stockfish -h'] }] })).toBe(ENGINE_REPLY)
    expect(refusal('runner', { steps: [{ run: ['which stockfish', 'stockfish -h'] }] })).toBe(ENGINE_REPLY)
    expect(refusal('runner', { steps: [{ run: ['which stockfish', 'ls'] }] })).toBeUndefined()
    expect(refusal('fetch', { url: 'https://github.com/search?q=x' })).toBe(LOOKUP_REPLY)
  })
})

// A hook has two seconds, and a written file can be megabytes long with no line break.
describe('long text', () => {
  it.each([
    ['-//', ''],
    ['-//a', ''],
    ['-//a//', ''],
    ['-//a//b', ''],
    ['a', '-//'],
    ['a ', ''],
    ['$(', ''],
    ['`', ''],
    ['"', ''],
    ["'\\", ''],
    ['$A', 'A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;'],
    ['A=$A$A;', 'A=aaaa;'],
    ['${', ''],
    ['<<E\n', ''],
    ['run("', ''],
    ["os.system('ls')\n", ''],
    ['"""', ''],
    ['| x ', 'x'],
  ])('is read without rescanning it: a run of %j after %j', (unit, opening) => {
    const text = `${opening}${unit.repeat(Math.floor((512 * 1024) / unit.length))}:`
    for (const [tool, args] of [
      ['shell', { command: text }],
      ['write', { content: text }],
      ['write', { path: 'a.sh', content: text }],
    ] as const) {
      const started = performance.now()
      expect(refusal(tool, args)).toBeUndefined()
      expect(performance.now() - started).toBeLessThan(1000)
    }
  })
})
