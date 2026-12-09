import { expect, it } from 'vitest'
import { prCreateRefusal } from '../../src/runtime/pr-guard.js'
import type { TicketHead } from '../../src/sources/github-pull.js'

const OPEN = "Open this ticket's PR with gh pr create --head agent/x."
const OTHER =
  "This ticket's PRs use branch agent/x; push your commits there and open the PR with gh pr create --head agent/x."
const OWN: TicketHead = { ref: 'agent/x' }
const NAMED: TicketHead = { name: 'x' }

it.each<[string, TicketHead | undefined, string | undefined]>([
  // The ticket's branch, literally, in any form gh reads.
  ['gh pr create --head agent/x --fill', OWN, undefined],
  ['gh pr create --fill --head=agent/x', OWN, undefined],
  ['gh pr create -H agent/x --fill', OWN, undefined],
  ['gh pr create --head "agent/x" --title "Fix"', OWN, undefined],
  ["gh pr create --head 'agent/x'", OWN, undefined],
  ['gh pr create --head owner:agent/x --fill', OWN, undefined],
  ['gh pr create \\\n  --title "Fix" \\\n  --head agent/x', OWN, undefined],
  // No head, a head that needs expanding, or another branch.
  ['gh pr create --fill', OWN, OPEN],
  ['gh pr create --head "$B" --fill', OWN, OPEN],
  ['gh pr create --head $env:B', OWN, OPEN],
  ['gh pr create --head %B%', OWN, OPEN],
  ['gh pr create --head `git branch --show-current`', OWN, OPEN],
  ['gh pr create --head=readme/agent/x', OWN, OTHER],
  ['gh pr create -H agent/x-readme', OWN, OTHER],
  ['gh pr create --head agent/x-readme --fill', NAMED, OTHER],
  ['gh pr create --fill', NAMED, OPEN],
  // Before the ticket's first PR, any branch whose last segment is its short name.
  ['gh pr create --head readme/agent/x', NAMED, undefined],
  // Wherever a command starts, and however gh is named.
  ['cd repo && gh pr create --fill', OWN, OPEN],
  ['cd repo; gh.exe pr create --fill', OWN, OPEN],
  ['/usr/bin/gh pr new --fill', OWN, OPEN],
  ['C:\\tools\\gh.cmd pr create --fill', OWN, OPEN],
  ['git push -q origin agent/x\ngh pr create --title Fix', OWN, OPEN],
  ['GH_REPO=acme/app gh pr create --head readme/agent/x', OWN, OTHER],
  ['gh pr create -H=agent/x --fill', OWN, undefined],
  ['gh pr create --head agent/x --fill && gh pr create --fill', OWN, OPEN],
  ['cd repo && gh pr create --head agent/x --fill | tee pr.txt', OWN, undefined],
  // Text that names the command, and other gh commands, run as they are.
  ['echo gh pr create', OWN, undefined],
  ['gh pr view 7', OWN, undefined],
  ['gh pr list --head agent/y', OWN, undefined],
  ['git commit -m "gh pr create"', OWN, undefined],
  // A ticket without a short name is left to the host's check of the PR.
  ['gh pr create --fill', undefined, undefined],
])('%j with %j', (command, head, refusal) => {
  expect(prCreateRefusal(command, head, 'x')).toBe(refusal)
})
