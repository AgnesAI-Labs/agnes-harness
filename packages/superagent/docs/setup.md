# Superagent setup guide

Instructions for an agent that sets up Superagent on AGH with its operator. If you are a person, ask your coding agent
to read this file and follow it.

Superagent turns requests on one GitHub repository (and, optionally, Feishu chats) into tickets and gives each ticket to
its own AGH session, which works on a branch and opens a pull request. It acts as a separate GitHub account, with the
permissions that account has. Read [Before you start](#before-you-start) first: two of its rules are not optional.

## How to run the setup

The setup takes as little of the operator's attention as possible.

- **Before the first question,** read only this file and run the probe below once. Read nothing else until every answer
  is collected.
- **Ask one question per message,** about one thing. Wait for the answer before the next one. Skip a question the probe
  already answers.
- **Keep each message under 300 words,** unless the operator asks for more. Give each question a recommended answer the
  operator can accept with one word, and one sentence on why it matters.
- **Do not execute while asking.** Collect every answer, then send one message with the full plan, and execute only
  after the operator confirms it.
- **Never ask for a secret in the chat.** Steps that need the operator's hands, such as creating an account, signing a
  CLI in or entering an app secret, go into one message with the exact commands to run in their own terminal.

## Before you start

- **macOS, Linux or Windows.** On Windows the ticket sessions and the prepare command run in Windows PowerShell, where
  a variable reads as `$env:NAME`, the shims are `.cmd` files, and Git for Windows is required: git runs the agent's
  credential helper with its own shell. The Windows differences are noted in the steps below.
- **Branch protection on the repository is required.** The agent pushes branches named
  `agent/<short name>-<ticket id prefix>` (the ticket's English short name and the first 12 characters of its id; the
  part after `agent/` is the `DSH_SUPERAGENT_NAME` value in the ticket's `SUPERAGENT.md`) and opens pull requests; it
  never pushes to the default branch and never merges unless you enable auto-merge. Branch protection is what makes that
  a rule instead of a habit. On the default branch, require a pull request with at least one approving
  review, and refuse force pushes and deletions. Do not start Superagent on a repository without it.
- **A dedicated system user is strongly recommended.** Each ticket's session runs with full access to the machine as the
  user that runs the AGH daemon. A separate operating-system user with no access to your own files, keys or signed-in CLIs
  limits what a mistaken or manipulated session can reach. Create the user, run everything below as that user, and give it
  nothing you would not give the agent.
- **A dedicated GitHub account.** Everything the agent writes appears under its name. Use a new account, never the
  operator's own, and give it the least access that works: write access to the one repository.
- **A separate AGH home.** Superagent keeps its database, its git configuration and its ticket directories under its own
  AGH home, apart from the home the operator works in, so that it can restart without closing the operator's sessions.

## 1. Probe

Run once, as the user that will run Superagent, and keep the result to yourself:

```sh
git --version; gh --version | head -1; node -v
gh api user --jq .login          # the operator's own login, a recommendation for question 5
echo "${AGH_HOME:-$HOME/.agh}"
```

- **Prerequisites:** AGH installed with a model provider configured (see [Install](../../../docs/guide/install.md)),
  git 2.32 or later, and GitHub CLI 2.48 or later. A missing one becomes an item of the plan, not a question.
- **Existing setup:** saved Superagent configuration or work may be an earlier setup; confirm whether to continue it.
  Installation alone is expected in a new home.

## 2. Questions

Ask in this order, one per message, following the flow of work: where requests come from, who may ask, then what the
agent does with a ticket. Recommendations are in brackets.

**Sources: where requests come from.**

1. **Sources.** Should the agent take requests from GitHub only, or also from Feishu chats? [GitHub only, unless the team
   works in Feishu.]
2. **Repository.** Which github.com repository should the agent work on, as `owner/name`?
3. **Agent account.** Which GitHub user account will the agent act as? [A dedicated account, never the operator's own.] It
   may not exist yet; creating it is an operator step.
4. With Feishu: **which chats,** by name? The agent looks up their ids after the bot is configured.

**Policy: who may ask for work.**

5. **On GitHub.** Which GitHub logins may ask the agent for work? [Only the operator's own login: the agent acts only for
   people on this list, and a short list keeps the noise low while the team learns how the agent behaves.]
6. With Feishu: **who may ask in Feishu?** [Everyone in the first chat, kept in sync with its members.]

**Execution: what the agent does with a ticket.**

7. **Checkout.** How should each ticket get its copy of the repository? [A clone into the ticket directory: the prepare
   command runs inside a new ticket's directory, and the repository goes to its `repo/` subdirectory.]
8. **Commit identity.** Who should the agent's commits name as author? [The agent account, so its work is visibly its
   own.] Another identity goes into the Delivery requirements prompt section.
9. **Auto-merge.** Should the agent enable auto-merge on its own pull requests once they are ready and approved? [No:
   people merge until the agent's pull requests have been right for a while.]

Do not ask about values with a good default; list them in the plan instead: the branch prefix `agent/`, accept mode
`observe` (which records proactive work without doing it), and the default rules and prompt sections.

## 3. Plan

Send one message, under 300 words: what will be installed, the accounts and CLIs, the settings to save, the operator
steps, and the defaults. Ask for one confirmation.

## 4. Execute

1. **Operator steps first.** One message with what only the operator can do, as the dedicated system user: create the
   agent GitHub account and add it to the repository with write access; accept the invitation as the agent account; and
   turn on the branch protection above. For Feishu, provide an already configured bot lark-cli wrapper:
   1. Configure the dedicated bot's authentication outside AGH and set the wrapper's strict-mode to `bot`.
   2. Verify that the wrapper executable is accessible to the AGH service user and record its absolute path.
      Keep credentials in the wrapper/CLI's own private configuration; do not put them in Superagent settings.
   3. Enable `im.message.receive_v1` and the message/history/member/resource permissions needed by the bot,
      then add the bot to the chats it should receive. Coordinate the event consumer handover before enabling it.
      In group chats Feishu pushes only the messages that mention the bot; Superagent reads topic replies without a
      mention from the chat history, which needs `im:message.group_msg`. Without it those replies are not received.

   Superagent uses this CLI directly in its trusted backend. It does not require an AGH Feishu plugin,
   channel instance, pairing or instance/group claim.
   The agent account is signed in in step 5. Wait until the operator says it is done.
2. **A separate AGH home.** Pick a directory for it and use it for every `agh` command and for the daemon:

   ```sh
   export AGH_HOME="$HOME/superagent-agh"
   ```

   Create it with the first command that uses it, and configure a model provider in it as in
   [Install](../../../docs/guide/install.md). Enter the model account's API key in the model settings (the Web
   settings page, or `/provider` in the TUI), which keep it in this home's credential store. Do not use a `secret://`
   reference to an `AGNES_SECRET_*` environment variable: the daemon checks the runtime in a process that does not
   receive `AGNES_*` variables, and start-up fails with `E_SECRET_UNRESOLVED`. Start the daemon once as usual
   (`agh serve`).
3. **Open the plugin.** Select **Superagent** in the sidebar. AGH installs and enables the official bundled package by
   default, preserving earlier disable or uninstall choices and capability ceilings. If previously disabled, enable it
   from **Plugins**; if removed, reinstall from **Plugins → Marketplace** after reviewing its capabilities
   (see [Plugins](../../../docs/guide/packages.md)). From a terminal, install or upgrade it with
   `agh plugins add file:./bundled-plugins/superagent`, never with the payload's absolute path: only this reserved
   source gets the bundled-app grant Superagent runs with, and the install review refuses any other. It waits for configuration without listening to sources, opening
   work sessions or calling models; the setup problem is expected until the agent's environment is ready.
4. **Fix the state directory.** Superagent writes the agent's environment into its state directory, the plugin setting
   `stateDir`. Either set `stateDir` to an absolute path of your choice on the plugin's settings page, or leave it unset
   and read the default from the **Deployment** page of the panel (it is under the AGH data directory, in
   `bundled-apps/<hash>`). On Windows leave it unset: only that default directory admits the current user alone, and
   Superagent refuses a `stateDir` outside it. Below, `<stateDir>` stands for it:

   | Path | What it is |
   | --- | --- |
   | `<stateDir>/worker-bin` | Shims for `gh` and the commands the agent must not use (`.cmd` files on Windows). Superagent writes it. |
   | `<stateDir>/worker-gitconfig` | The agent's git configuration: its identity and credential helper. Superagent writes it. |

5. **Give the agent a GitHub CLI and sign it in.** As the dedicated system user, make a `gh-agent` wrapper that runs `gh`
   with the agent's own configuration directory, never the operator's, and sign in with it:

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   ~/.local/bin/gh-agent auth login
   ~/.local/bin/gh-agent api user --jq .login   # prints the account the agent acts as
   ```

   On macOS, sign in with `gh-agent auth login --insecure-storage` (a classic token: `--with-token --insecure-storage`)
   so the token stays in the wrapper's configuration directory: ticket sessions run inside the macOS sandbox, which
   cannot read the keychain where `gh` keeps a token otherwise, and the agent's `gh` would act signed out there. The
   setup check reports a token in the keychain (`agentTokenInKeychain`).

   On Windows the wrapper is a `gh-agent.cmd` file. Have it run `gh.exe` by its full path (`where.exe gh` prints it),
   so it never reaches Superagent's `gh` shim, and keep it in a path of ASCII characters only, such as
   `C:\Superagent\bin`: the shim names it, and `cmd.exe` misreads other characters in a batch file (Superagent refuses
   such a path with `agentCliPathNotAscii`). The same holds for the `gh.exe` path written into the wrapper: one under
   the profile (a per-user install by winget or scoop) is written through `%LOCALAPPDATA%` or `%USERPROFILE%`, which
   `cmd.exe` expands when it runs; any other path that is not ASCII stops the recipe, and `gh.exe` must move. In
   PowerShell:

   ```powershell
   New-Item -ItemType Directory -Force C:\Superagent\bin | Out-Null
   $gh = (Get-Command gh.exe).Source.Replace($env:LOCALAPPDATA, '%LOCALAPPDATA%').Replace($env:USERPROFILE, '%USERPROFILE%')
   if ($gh -match '[^\x20-\x7e]') { throw "Move gh.exe to a path of ASCII characters: $gh" }
   Set-Content -Encoding ascii C:\Superagent\bin\gh-agent.cmd "@set `"GH_CONFIG_DIR=%USERPROFILE%\.config\gh-agent`"`r`n@`"$gh`" %*"
   C:\Superagent\bin\gh-agent.cmd auth login
   C:\Superagent\bin\gh-agent.cmd api user --jq .login
   ```

   A batch file cannot pass a line break on in an argument, and a quote in one is safe only as Superagent escapes it
   for the two `cmd.exe` passes of its own call: Superagent sends a comment's text to it on standard input, and tells
   the Windows sessions, whose PowerShell does not escape for `cmd.exe`, to give text from people to `gh` in a file or
   on standard input (`--body-file`), never on its command line.

   Sign in through the browser, as the dedicated agent account, a collaborator with write access to this one
   repository only; for a trial, the operator's own account works too, and the agent then acts as the operator. Superagent receives requests through the account's notifications, and GitHub's notifications API
   accepts only a browser sign-in or a classic token. **Fine-grained personal access tokens are not supported**: the
   notifications API refuses them, and the setup check reports "The agent's GitHub token cannot read notifications". A
   classic personal access token (`gh auth login --with-token`) works with the `repo` and `notifications` scopes and
   reaches every repository the account can reach. Branch protection on the default branch, not the token, is what
   keeps the agent from pushing there or merging without approval; Superagent never reads it.

6. **Keep the daemon as it is.** It needs no `HOME` or `PATH` of the agent's: Superagent opens each of its sessions with
   the agent's environment (the shims first on `PATH`, `<stateDir>/worker-gitconfig` as the git configuration, no
   `GH_TOKEN` or `GITHUB_TOKEN`), so they act as the agent account and never as the operator, even when the operator is
   signed in on the same machine. On every start and every check it resolves the agent account, rewrites that
   environment and checks, in it, that git asks only the agent's CLI for github.com credentials and that the CLI acts
   as the agent, and reports a setup problem with its cause otherwise. After fixing a problem, changing the agent
   account or repairing the CLI's sign-in, select **Check again** on the overview (`superagent.setup.check`), or save
   the GitHub Source unchanged in the panel. Restarting the daemon does not necessarily restart Superagent, so it may
   keep the account it found at its last start until you do. Sessions keep the daemon's `HOME`, so a `machine github.com`
   or `default` entry in its `~/.netrc` would sign git in before the agent's CLI; Superagent refuses one (`agentNetrc`). An earlier setup whose daemon starts with
   `HOME="<stateDir>/home"` and the shims on `PATH` keeps working; the deployment guide's
   [Run as a service](../../../docs/guide/superagent.md#run-as-a-service) says how to move it to the wrapper.
7. **Save the settings.** Open the **Superagent** entry on the home page and save from the **Settings** tab, or, for a
   setup agent, through the services in [Settings services](#settings-services). The agent's own tools cannot change the
   account or execution-environment fields, only the panel and these services can. In this order:
   1. **Sources:** the GitHub Source: the repository, and the absolute path of the `gh-agent` wrapper as its CLI; then
      the Feishu Source if used: the absolute **Bot CLI path**, chats and each chat's mention/all-message policy,
      direct messages and other chats. Saving verifies authentication, strict-mode bot and the bot's identity;
      the saved field displays its name, app ID and open ID. The service field is `config.cli`.
      Old channel-instance settings open with existing chat choices preserved, but need this path before listening.
      Add a group to the received chats before people ask there: messages sent before it was added are not processed
      later, so ask them to mention the bot again.
   2. **Policy:** the requester allowlist; optionally sync it from a chat the bot has joined. Incomplete member
      reads do not replace the existing list. Only listed people can originate explicit work.
   3. **Execution:** the ticket directory root and the prepare command from question 7, for example
      `git clone "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" repo`. The command runs with `sh -c`, and on
      Windows with Windows PowerShell (`powershell -NoProfile -NonInteractive -Command`), where the same command reads
      the variable as `$env:DSH_SUPERAGENT_GITHUB_REPOSITORY` and `&&` does not exist; the panel shows the example for
      the daemon's platform and inserts a variable in its form.
   4. **Prompts:** the commit identity of question 8 and the auto-merge answer of question 9 in Delivery requirements.

   Every save keeps a version, shown in the history of the Settings tab. A save that changes the agent's account or CLI
   re-runs the deployment check; a refused save names the setup problem.
8. **Failures.** A setup problem is shown on the overview and on the settings that fix it, in plain words. Fix it, then
   select **Check again** (`superagent.setup.check`). Ask the operator only for what you cannot fix yourself.

## Settings services

The panel is a client of the plugin's profile services; a setup agent calls the same ones. There is no `agh` command for
them: use the SDK client of the daemon, as the plugin's own end-to-end test does.

```ts
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createClient, memoryJournal } from '@agnes/sdk'

const owner = JSON.parse(readFileSync(`${process.env.AGH_HOME}/daemon/owner.json`, 'utf8'))
// On Windows the socket is a named pipe, which the SDK opens only with the identity of the daemon process serving it.
const pipe = owner.socketPath.startsWith('\\\\.\\pipe\\')
const client = createClient({
  journal: memoryJournal(),
  auth: { kind: 'local' },
  transport: {
    kind: 'unix',
    path: owner.socketPath,
    ...(pipe ? { serverIdentity: { pid: owner.pid, processStartId: owner.processStartId } } : {}),
  },
})
await client.initialize()
// The extension id is derived from the plugin row id, `d1215cfcd1af03a1` for this plugin.
const extension = `plugin/${createHash('sha256').update('ext:agnes.superagent/main').digest('hex').slice(0, 16)}`
const query = async (service: string, input: object = {}) =>
  (await client.extensions.callScoped({ extension, service, input })).output
const effect = async (service: string, input: object) =>
  (await client.extensions.callScoped({ extension, service, input, operationId: crypto.randomUUID() })).output
```

Services that read are queries, services that change something are effects (give each its own `operationId`; reuse one
only to retry the same call). The ones a setup uses:

| Service | Input | Result |
| --- | --- | --- |
| `superagent.settings.get` | none | `blocks.{policy,eval,executor}` as `{ value, revision }`, and `sources` with each Source's fields and revision |
| `superagent.settings.save` | `block` (`policy`, `eval`, `executor`, or `source:<id>`), `value`, `revision` | `{ revision, restarting }` |
| `superagent.prompts.get` / `superagent.prompts.save` | none / `config`, `baseRevision` | the prompt versions / `{ revision }` |
| `superagent.state` | none | setup problem, accounts, load and the health of each part |
| `superagent.setup.check` | none | `{ restarting }`; runs the deployment check again |

Save one block at a time, with the `revision` read from `superagent.settings.get` just before. For a Source block the
value is `{ enabled, config }`, with the fields the Source declares in `superagent.settings.get`.

A refusal is a normal result, not an exception: it is `{ failure: { status, error, ... } }`.

- `status: 409` means the block changed since you read it: read `superagent.settings.get` again and retry with the new
  `revision`.
- `status: 400` with `issues` names the invalid fields; with `setup` it names the setup problem (a missing or signed-out
  CLI, an unreadable repository). Fix that, then save again.
- `status: 503` means Superagent has not finished starting: wait and retry.
- A result with `restarting: true` means the save re-runs setup: wait until `superagent.state` answers without a setup
  problem before the next save, and read the revisions again.

```ts
const current = (await query('superagent.settings.get')) as { blocks: { executor: { value: object; revision: number } } }
const { value, revision } = current.blocks.executor
const result = await effect('superagent.settings.save', {
  block: 'executor',
  value: { ...value, prepare: 'git clone "https://github.com/acme/widgets.git" repo' },
  revision,
})
```

## 5. Verify and hand over

The panel's overview shows no setup problem, and the Sources are ready. Then send one message, under 300 words:

- Where to look: the **Superagent** entry on the AGH home page.
- How to try it: from an account on the allowed list, comment `@<agent login> <request>` on an issue in the repository.
  A ticket appears on the overview within about a minute. Mentioning the agent in a closed issue opens no ticket;
  reopen the issue first.
- How tickets continue: follow-up messages in the same conversation continue its ticket, including a ticket that has
  ended. For new work, start a new conversation: a new issue, or a new Feishu message (in a direct message, a new
  message rather than a reply to the old one).
- Three rules for the operator: start narrow, tune for less noise, and own what the agent says.
- How to stop it: use **Pause** on the Execution tab to stop new work at once, or disable the plugin under Plugins; a
  running ticket's session is stopped and its work is picked up again after the plugin is enabled.
