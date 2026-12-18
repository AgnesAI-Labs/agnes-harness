import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { hardBlockedCommand } from '../src/command-table/hard-block.js'
import {
  destructiveCommand,
  OUTWARD_COMMAND_RULES,
  OUTWARD_KNOWN_GAPS,
  OUTWARD_NESTING,
  outwardCommand,
} from '../src/command-table/outward.js'

const nested = (depth: number, inner: string): string =>
  depth === 0 ? inner : `bash -c ${JSON.stringify(nested(depth - 1, inner))}`

describe('Full Access destructive command review', () => {
  it.each([
    "find . -name '-delete' -print",
    "find . -name '*.log' -exec echo rm {} +",
    "printf '%s' '*.log' | xargs -0 echo rm",
    'Remove-Item -Path *.tmp -WhatIf',
    'Remove-Item -Path:*.tmp -WhatIf',
    'Get-ChildItem *.log | Remove-Item -WhatIf',
    'cmd /c echo del /s /q *.log',
    "rm -- 'release?.zip'",
    "find . -name '*.tmp' -exec echo '{}' \\;",
    "echo '示例 ：rm -rf /'",
    'git push -u origin topic',
    'git push --set-upstream origin HEAD:refs/heads/topic',
    'git -C "my repo" push --follow-tags origin main',
    'git push --force-with-lease --dry-run origin topic',
    'git push -o --force origin topic',
    'git push --porcelain --tags',
    'git push --force-if-includes origin branch',
    'git pull --ff-only',
    'git pull --rebase --autostash',
    'git status && git fetch --prune && git push',
    'git clean -ndfx',
    'git checkout -b topic',
    'git checkout -b topic origin/main',
    'git switch --track origin/feature',
    'git tag -a release -m "first release"',
    'git rm -r --cached generated',
    'git rm -rn generated',
    'git switch -c topic',
    'git branch -d merged',
    'git restore --staged -- file',
    'git reset --soft HEAD~1',
    'git commit -m "git push --force" && echo "rm -rf build"',
    'rm -f one.tmp',
    'rm -- -rf',
    'Remove-Item -Recurse dir -WhatIf',
    'rm -Recurse dir -WhatIf',
    'git restore --help',
    'git checkout -bfix-login',
    'git push --force origin main',
    'git push --force-with-lease=main:abc origin main',
    'git push -uf origin main',
    'git push -o --dry-run -f origin main',
    'git push -fn --no-dry-run',
    'git push origin +HEAD:main',
    'git push origin :topic',
    'git push --delete origin topic',
    'git push origin -d topic',
    'git push --mirror',
    'git push --prune origin',
    'git-push -f',
    'git status && env X=1 git -C "my repo" reset --hard HEAD',
    'bash -lc "git clean -fdx"',
    'git branch -D topic',
    'git branch --force --delete topic',
    'git rm -rf generated',
    'git tag -d release',
    'git worktree remove --force dir',
    'git checkout -- file',
    'git checkout HEAD file',
    'git checkout ./file',
    'git checkout --theirs file',
    'git checkout .',
    'git switch --discard-changes topic',
    'git restore --staged --worktree -- file',
    'git restore .',
    'git stash drop stash@{0}',
    'git stash clear',
    'git commit -m "文档; rm -rf build"',
    'echo "示例 (rm -rf build)"',
    'echo "example; rm -rf build" > manual.txt',
    "printf '示例; rm -rf build'",
    'git status && npm test',
    'Remove-Item -LiteralPath "report[1].txt"',
    'Remove-Item -LiteralPath "a*.log"',
    'rm .\\logs\\* -WhatIf',
    'del .\\logs\\*.log -WhatIf:$true',
    'Get-ChildItem -Recurse | Remove-Item -WhatIf',
    'rm -f file.txt',
    'echo "rm -rf build" | cat',
    'rm -f "version?.txt"',
    'rm -Force file.txt',
    'echo y | rm -i one.tmp',
    'echo y | rm -i one.tmp 2> errors.txt',
    'rm -- "a b.tmp" 2>> errors.txt',
    'rm -f one\\ file.tmp',
    'rm -f -- one.tmp 2>/dev/null',
    'rm one.tmp && echo done',
    'rm -- "a,b.tmp"',
    'rm -- "logs/{a,b}.tmp"',
    'rm -- "logs/{1..3}.tmp"',
    'rm one.tmp && echo "rm two.tmp"',
    'rm one\\ file.tmp && echo done',
    'rm one.tmp && Remove-Item two.tmp -WhatIf',
    'cmd /c del /f /q /a:-r "one file.tmp"',
    'Remove-Item -LiteralPath "a,b.tmp" -Force -ErrorAction Stop',
    'Remove-Item -Path a.tmp,b.tmp -WhatIf',
    "Remove-Item -LiteralPath @('a.tmp','b.tmp') -WhatIf",
    "Remove-Item -Path @('one file.tmp')",
    "Remove-Item -Path one.tmp -Exclude 'a','b'",
    'Remove-Item -Path one.tmp -Include a,b -ErrorAction Stop',
    'rm -f -- one.tmp 2>&1',
    'rm -f -- one.tmp >output.log 2>&1',
    'Remove-Item -Path one.tmp -ErrorVariable errors 2>$null',
    'git rm a.tmp b.tmp && git push -u origin topic',
    'Remove-Item -Path .\\logs\\one.log -Force -WhatIf',
    'rm -Recurse:$false file.txt',
    'rm -LiteralPath .\\[app]\\file.ts',
    'rm -Force .\\logs\\*.log -WhatIf',
    'git commit -m "注释; rm -rf build" && echo "$(date)"',
    'git push -u origin topic # example; rm -rf build',
  ])('allows %s', (command) => expect(destructiveCommand(command)).toBe(false))
  it.each([
    'find ./build -type f -exec rm -f {} +',
    'rm -f a.tmp b.tmp c.tmp',
    'rm -f logs/{a,b}.tmp',
    'rm -- {part1,part2}',
    'rm -f logs/{1..3}.tmp',
    'rm one.tmp && rm two.tmp',
    'git status && rm one.tmp; rm two.tmp',
    'rm -- "a one.tmp" "-b.tmp"',
    'rm one.tmp 2>errors.log two.tmp',
    'sudo /bin/rm a b',
    'rmdir one two',
    'cmd /c del /q a.tmp b.tmp',
    'Remove-Item -Path a.tmp,b.tmp -Force',
    'Remove-Item -LiteralPath "a.tmp","b.tmp"',
    "Remove-Item -LiteralPath @('a.tmp','b.tmp')",
    "Remove-Item -Path @('*.tmp')",
    "Remove-Item -LiteralPath @('a.tmp', 'b.tmp') -WhatIf:$false",
    'rm one.tmp 2>&1 two.tmp',
    'rm -f -- one.tmp two.tmp >output.log 2>&1',
    'ri -Path:a.tmp,b.tmp',
    'git status && rm one.tmp two.tmp',
    "find . -name '*.tmp' -execdir /bin/rm -- {} \\;",
    'xargs -0 rm -f < list.txt',
    'find . -print0 | xargs -0 -I {} rm -- {}',
    'Get-ChildItem *.tmp | Remove-Item -Force -Confirm:$false',
    'Get-ChildItem *.tmp |\r\n  Remove-Item -Force',
    'Get-ChildItem *.tmp | Remove-Item -Force 2>$null',
    'Get-ChildItem *.tmp | Remove-Item 2>&1',
    'Get-ChildItem *.tmp | Remove-Item -Force > out.txt',
    'Remove-Item -Path:*.tmp -Force',
    'Get-ChildItem *.log | Remove-Item -Force -ErrorAction SilentlyContinue',
    "Remove-Item -Path:'*.log'",
    'Remove-Item -Recurse:$true out',
    'cmd /c del /q *.tmp',
    'rm -rf build 2>/dev/null',
    'rm -f -- *.tmp',
    'git status && rm -rf build',
    'git rebase --exec "rm -rf build" main',
    'git submodule foreach "rm -rf build"',
    'git commit -m "示例 $(rm -rf build)"',
    'echo "示例 `rm -rf build`"',
    'echo "文档; rm -rf build" && rm -rf dist',
    'bash -lc "echo 中文; rm -rf build"',
    'rm -f logs/*.log',
    'rm -f reports/file?.tmp',
    'Remove-Item -Path .\\logs\\*.log -Force',
    'Remove-Item -Path "*.log"',
    'Remove-Item -Path *.log -WhatIf:$false',
    'Get-ChildItem .\\logs -Recurse -File | Remove-Item -Force',
    'gci *.tmp | Where-Object Length | ri',
    'Get-ChildItem .\\logs -File | Remove-Item -ErrorAction Stop',
    'rm -- -example*.txt',
    'rm -rfv build',
    'gci -File | Remove-Item -Filter *.log',
    'rm -rf build -- -WhatIf',
    'git status # comment\nrm -rf build',
    'sudo rm -rf build',
    'find . -name "*.tmp" -delete',
    'Remove-Item -Recurse -Force dir',
    'Remove-Item -r dir',
    'rm -f build/*',
    'cmd /c rd /s /q dir',
  ])('asks for %s', (command) => expect(destructiveCommand(command)).toBe(true))

  it.each([
    ['rm "*.log"', true, false],
    ['rm -LiteralPath "*.log"', false, false],
    ['rm -f "*.log"', true, false],
    ['rm -f *.log', true, true],
    ['rm -f -- "*.log"', true, false],
    ['rm a.tmp,b.tmp', true, false],
    ['rm "a.tmp,b.tmp"', false, false],
    ["rm 'a.tmp','b.tmp'", true, false],
  ] as const)('uses the shell wildcard rules for %s', (input, powershell, posix) => {
    expect(destructiveCommand(input, 'powershell')).toBe(powershell)
    expect(destructiveCommand(input, 'posix')).toBe(posix)
  })
})

describe('outwardCommand', () => {
  it.each(OUTWARD_COMMAND_RULES.flatMap((rule) => rule.match.map((sample) => [rule.id, sample] as const)))(
    '%s holds %j',
    (id, sample) => {
      expect(outwardCommand(sample)).toBe(id)
    },
  )

  it.each(OUTWARD_COMMAND_RULES.flatMap((rule) => rule.notMatch.map((sample) => [rule.id, sample] as const)))(
    '%s lets %j through',
    (_id, sample) => {
      expect(outwardCommand(sample)).toBeUndefined()
    },
  )

  it.each(OUTWARD_NESTING.match)('counts nesting it does not read as a hit: %j', (sample) => {
    expect(outwardCommand(sample)).toBe(OUTWARD_NESTING.id)
  })

  it('reads three levels of shell payload and stops after that', () => {
    expect(outwardCommand(nested(3, 'git push'))).toBe('git-push')
    expect(outwardCommand(nested(3, 'ls'))).toBeUndefined()
    expect(outwardCommand(nested(4, 'ls'))).toBe(OUTWARD_NESTING.id)
  })

  /**
   * Every input from the independent review of the first implementation, with what the rules say
   * now. Rows that expect `undefined` were false hits.
   */
  it.each([
    // An alias makes any word run push.
    ['git -c alias.p=push p', 'git-push'],
    ["git -c 'alias.x=!git push' x", 'git-push'],
    ['git config alias.ship push && git ship', 'git-push'],
    // Shell builtins and options that run their arguments.
    ['eval git push', 'git-push'],
    ["eval 'git push'", 'git-push'],
    ["env -S 'git push'", 'git-push'],
    ["env --split-string='git push'", 'git-push'],
    ["bash -c -- 'git push'", 'git-push'],
    // Other shells.
    ["fish -c 'git push'", 'git-push'],
    ["pwsh -c 'git push'", 'git-push'],
    ['cmd /c git push', 'git-push'],
    ["busybox sh -c 'git push'", 'git-push'],
    // Wrappers and launchers.
    ['find . -exec git push \\;', 'git-push'],
    ['watch -n 1 git push', 'git-push'],
    ['parallel git push ::: origin', 'git-push'],
    ["script -qc 'git push' /dev/null", 'git-push'],
    ["su -c 'git push' me", 'git-push'],
    ['setsid git push', 'git-push'],
    ['stdbuf -oL git push', 'git-push'],
    ['flock /tmp/l git push', 'git-push'],
    ['xcrun git push', 'git-push'],
    ['uv run git push', 'git-push'],
    ['poetry run git push', 'git-push'],
    ['bundle exec git push', 'git-push'],
    ['npm exec -- git push', 'git-push'],
    ['npm x git push', 'git-push'],
    ['direnv exec . git push', 'git-push'],
    ['op run -- git push', 'git-push'],
    ['time sudo git push', 'git-push'],
    ["time bash -c 'git push'", 'git-push'],
    // git running a command of its own.
    ["git submodule foreach 'git push'", 'git-push'],
    ["git rebase --exec 'git push' HEAD~1", 'git-push'],
    // Nesting deeper than the rules read.
    [nested(4, 'git push'), OUTWARD_NESTING.id],
    // Rule-category gaps.
    ['docker buildx build --push .', 'package-publish'],
    ['npm dist-tags add x@1 next', 'package-publish'],
    ['npm access set status=public', 'package-publish'],
    ['uv publish', 'package-publish'],
    ['poetry publish', 'package-publish'],
    ["gh api -H 'X-HTTP-Method-Override: DELETE' repos/o/r", 'gh-write'],
    ['curl -K cfg https://example.test/x', 'http-write'],
    ['git subtree push --prefix d origin main', 'git-push'],
    ['git lfs push origin main', 'git-push'],
    ['git-push origin', 'git-push'],
    ['npm pub', 'package-publish'],
    ['curl -X GET -X POST https://example.test/x', 'http-write'],
    ['gh api -X GET -X POST repos/o/r/issues', 'gh-write'],
    // False hits the review measured that are no longer hits.
    ['curl -X POST localhost:3000/api', undefined],
    ['curl -d a=1 http://127.0.0.1:8080/x', undefined],
    ['ssh -V', undefined],
    ['scp a b', undefined],
    ['npm test -- --grep publish', undefined],
    ['cargo run --bin publish', undefined],
    ['cargo test owner', undefined],
    ['docker logs push', undefined],
    ['git push --dry-run', undefined],
    ['npm publish --dry-run', undefined],
    // False hits the review measured that stay hits: each reaches a remote or changes account state.
    ['curl -d a=1 https://example.test/x', 'http-write'],
    ['ssh -T git@github.com', 'remote-shell'],
    ["gh api graphql -f query='query{viewer{login}}'", 'gh-write'],
    ['gh auth login', 'gh-write'],
    ['gh repo set-default o/r', 'gh-write'],
    // Second review: a dry-run word that may be another option's value, or a verb without a dry run.
    ['git push -o --dry-run origin main', 'git-push'],
    ['rsync --log-file --dry-run ./x host:/y', 'remote-shell'],
    ['rsync --out-format -n ./x host:/y', 'remote-shell'],
    ['npm owner add u pkg --dry-run', 'package-publish'],
    ['npm dist-tag add x@1 latest --dry-run', 'package-publish'],
    ['npm access set status=public --dry-run', 'package-publish'],
    ['npm unpublish x --dry-run', 'package-publish'],
    ['npm publish --access public --dry-run', undefined],
    ['rsync -av --dry-run ./a host:/b', undefined],
    // Second review: keywords, `!`, builtins and redirections before the command.
    ['if true; then git push; fi', 'git-push'],
    ['for x in 1; do git push; done', 'git-push'],
    ['while :; do git push; done', 'git-push'],
    ['if false; then :; else git push; fi', 'git-push'],
    ['! git push', 'git-push'],
    ['{ git push; }', 'git-push'],
    ['(git push)', 'git-push'],
    ['case x in a) git push;; esac', 'git-push'],
    ['builtin command git push', 'git-push'],
    ['if true; then exec git push; fi', 'git-push'],
    ['>/dev/null git push', 'git-push'],
    ['> out git push', 'git-push'],
    ['2>&1 git push', 'git-push'],
    ['if true; then echo push; fi', undefined],
    // Second review: a global option the lists do not know, taking the next word as its value.
    ['git --attr-source HEAD push', 'git-push'],
    ['npm --tag beta publish', 'package-publish'],
    ['npm --access public publish', 'package-publish'],
    ['npm --loglevel warn publish', 'package-publish'],
    ['cargo --config x=1 publish', 'package-publish'],
    ['cargo -Z unstable publish', 'package-publish'],
    ['cargo --color always publish', 'package-publish'],
    ['cargo --manifest-path a/Cargo.toml publish', 'package-publish'],
    ['docker --tlscacert ca push org/i', 'package-publish'],
    ['docker --tlscert c push org/i', 'package-publish'],
    ['docker --tlskey k push org/i', 'package-publish'],
    ['git --no-pager log --grep push', undefined],
    ['cargo --manifest-path a/Cargo.toml run --bin publish', undefined],
    ['npm --silent run publish', undefined],
    ['docker --tlscacert ca pull x', undefined],
    // Second review: gh reads are listed per command group; other groups and actions ask.
    ['gh label clone o/r', 'gh-write'],
    ['gh codespace create', 'gh-write'],
    ['gh cache delete 1', 'gh-write'],
    ['gh secret set X', 'gh-write'],
    ['gh variable set X', 'gh-write'],
    ['gh release upload v1 a', 'gh-write'],
    ['gh api repos/o/r -f a=1', 'gh-write'],
    ['gh some-extension list', 'gh-write'],
    ['gh release download v1', undefined],
    ['gh label list', undefined],
    ['gh secret list', undefined],
    ['gh variable get X', undefined],
    // Third review: a dry run turned off by its value, and send-email's `-n`.
    ['npm publish --dry-run false', 'package-publish'],
    ['npm publish --dry-run=false', 'package-publish'],
    ['npm publish --dry-run 0', 'package-publish'],
    ['npm publish --dry-run=no', 'package-publish'],
    ['pnpm publish --dry-run off', 'package-publish'],
    ['git send-email -n 0001.patch', 'git-push'],
    ['npm publish --dry-run', undefined],
    ['npm publish --dry-run=true', undefined],
    ['npm publish --dry-run true', undefined],
    ['git send-email --dry-run 0001.patch', undefined],
    // Third review: options the lists now know, and the shell's command modifiers.
    ['npm --loglevel info publish', 'package-publish'],
    ['npm --tag test publish', 'package-publish'],
    ['coproc git push', 'git-push'],
    ['noglob git push', 'git-push'],
    ['nocorrect git push', 'git-push'],
    // Third review: a later program word in a command is not rescanned, so these stay quiet.
    ['echo git push origin main', undefined],
    ['grep curl notes.txt', undefined],
    ['man ssh', undefined],
    ['which gh', undefined],
    ['brew install gh', undefined],
  ] as const)('review input %j: %s', (command, expected) => {
    expect(outwardCommand(command)).toBe(expected)
  })

  it.each([
    'npm test && git push',
    'env GIT_TRACE=1 git push',
    'timeout 30 git push',
    'git -c http.extraHeader=x push',
    'echo "$(git push)"',
    'sh -c \'bash -c "npm publish"\'',
    'git push\n',
  ])('reaches the outward command inside %j', (command) => {
    expect(outwardCommand(command)).toBeDefined()
  })
})

describe('known gaps', () => {
  it.each(OUTWARD_KNOWN_GAPS.map((gap) => [gap.kind, gap.input] as const))(
    '%s: %j is not matched',
    (_kind, input) => {
      expect(outwardCommand(input)).toBeUndefined()
    },
  )

  it.each(['docs/guide/security.md', 'docs/guide/security.zh-CN.md'])('%s lists every gap input', (path) => {
    const guide = readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8')
    for (const gap of OUTWARD_KNOWN_GAPS) expect(guide).toContain(`\`${gap.input}\``)
  })
})

describe('the hard block keeps its own reading', () => {
  it.each([nested(4, 'ls'), 'eval git push', 'find . -exec ls \\;'])('%j is not hard-blocked', (command) => {
    expect(hardBlockedCommand(command)).toBeUndefined()
  })
})
