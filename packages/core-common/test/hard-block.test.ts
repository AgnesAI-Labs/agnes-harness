import { describe, expect, it } from 'vitest'
import { HARD_BLOCK_RULES, hardBlockedCommand } from '../src/command-table/hard-block.js'

describe('hardBlockedCommand', () => {
  it.each(HARD_BLOCK_RULES.flatMap((rule) => rule.match.map((sample) => [rule.id, sample] as const)))(
    '%s blocks %j',
    (id, sample) => {
      expect(hardBlockedCommand(sample)).toBe(id)
    },
  )

  it.each(HARD_BLOCK_RULES.flatMap((rule) => rule.notMatch.map((sample) => [rule.id, sample] as const)))(
    '%s lets %j through',
    (_id, sample) => {
      expect(hardBlockedCommand(sample)).toBeUndefined()
    },
  )

  it.each([
    'if test -n "$ready"; then rm -rf /; fi',
    'time /bin/rm -rf ~',
    'sudo --user root rm -rf /',
    'echo ok; '.repeat(300) + 'sudo rm -rf /',
    'rm -rf "$HOME/./"',
    'rm -rf / >out',
    'rm -rf />out',
    'rm -rf /root/..',
    'rm -r "${HOME}/cache/.."',
    'Remove-Item -Path:C:\\ -Recurse',
    'Remove-Item -LiteralPath:$HOME -Recurse',
    'Remove-Item -Recurse -Path "$env:USERPROFILE\\."',
    'cmd /c del /q /s C:\\*.*',
    'printf test > "/dev/disk2"',
    'pwsh -Command "Remove-Item -Recurse C:\\\\"',
    'Clear-Disk -Number 1 -RemoveData',
    'Format-Volume -DriveLetter D',
    'Remove-Item -Recurse ~',
    'Remove-Item -Recurse ${env:USERPROFILE}',
    'rm -rf ${HOME}',
    'git rebase --exec "rm -rf /" main',
    'git submodule foreach "Remove-Item -Recurse ~"',
    'Remove-Item -Path $HOME -Recurse -Force',
    'Remove-Item -Recurse -Force "$env:USERPROFILE\\*"',
    'ri -r C:\\',
    'cmd /c rd /s /q D:\\',
    'pwsh -Command "Remove-Item ~ -Recurse"',
    '/bin/rm -r ~ -WhatIf',
    'sudo rm -rf /',
    'sudo -u root rm -rf /',
    'env FOO=1 rm -rf /',
    'FOO=1 rm -rf /',
    String.raw`r\m -rf /`,
    "'r'\\m -rf /",
    'FOO=1 BAR=2 /bin/rm -rf /',
    `${Array.from({ length: 20 }, (_, i) => `V${i}=1`).join(' ')} rm -rf /`,
    'sudo env FOO=1 rm -rf /./',
    'rm -rf /tmp/..',
    'rm -rf /../',
    'command rm -rf /',
    'nohup rm -rf ~ &',
    'timeout 5 rm -rf /',
    'nice -n 5 rm -rf /',
    'exec sudo env rm -rf /',
    '/bin/rm -rf /',
    '/usr/sbin/diskutil eraseDisk JHFS+ X disk2',
    String.raw`C:\Windows\System32\format.com C:`,
    String.raw`"C:\Windows\System32\format.com" D: /q`,
    'git status; rm -rf /',
    'ls && echo hi | rm -rf /',
    "bash -c 'rm -rf /'",
    'sh -lc "sudo rm -rf $HOME"',
    'bash -c "sh -c \'rm -rf /\'"',
    'echo "$(rm -rf /)"',
    'echo `rm -rf /`',
    'rm -rf / > /dev/null',
    'rm -rf "$HOME"',
    'rm -rf /*; ls',
  ])('blocks wrapped or compound %j', (command) => {
    expect(hardBlockedCommand(command)).toBeDefined()
  })

  it.each([
    "Remove-Item -Recurse -LiteralPath 'C:\\project' -WhatIf",
    'Clear-Disk -Number 1 -RemoveData -WhatIf',
    'Clear-Disk -?',
    'Format-Volume -?',
    'Format-Volume -DriveLetter D -WhatIf',
    'Get-Disk | Format-Table',
    'rm -rf "$HOME/cache"',
    "echo '文档 > /dev/disk2'",
    "printf 'erase example; rm -rf /' >/dev/null",
    "if test -n a; then echo 'rm -rf /'; fi",
    "find . -name '*.txt' -exec printf 'rm -rf /' {} +",
    'echo text >/dev/null',
    'Remove-Item -Recurse ~ -WhatIf',
    'Remove-Item -Recurse $HOME\\build',
    'Remove-Item -Recurse C:\\repo\\tmp',
    'git commit -m "中文例子; rm -rf /"',
    'printf "示例 >/dev/sda"',
    'rm -rf ./build',
    'rm -rf node_modules dist',
    'dd if=a of=b.img',
    'mkfs.ext4 image.img',
    'git commit -m "fix: rm -rf / handling"',
    'echo rm -rf /',
    "echo '$(rm -rf /)'",
    "echo 'x >/dev/sda'",
    "echo ':(){ :|:& };:'",
    String.raw`echo C:\Windows\System32\format.com C:`,
    'grep "rm -rf /" notes.md',
    "bash -c 'ls -la'",
    'sudo apt-get install jq',
  ])('does not block %j', (command) => {
    expect(hardBlockedCommand(command)).toBeUndefined()
  })
})
