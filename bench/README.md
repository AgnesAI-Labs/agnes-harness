# Benchmark tools

What it takes to run AGH on [FrontierHarness Arena Lite](https://hub.harborframework.com) (25 tasks) and to
publish the runs. None of it is part of the product: nothing under `packages/` refers to this folder and no
release contains it. A run uses the shipped `minimal` preset as it is and adds one thing to the home of the
run, the interceptor below.

| | |
|---|---|
| `interceptor/` | An extension that refuses ready-made chess engines and online lookups of the task |
| `arena/` | The Harbor agent, the script of one attempt, the build and the runner |
| `system-prompt.mjs` | Writes out the system prompt of a run and proves that it belongs to the log |
| `trajectory.mjs` | Makes a trajectory from a log, completes another adapter's, or checks one |
| `test/` | Tests of all of these; the ordinary test run includes them |

## Which commit

Build from a commit of `main` or `develop` that is pushed, with no local changes: the first line of every
log names the commit, and a submission has to point at it. `build.sh` builds what is committed and says so
when the working tree has more. All attempts of one round come from one build.

## Build

Needs Docker. The result runs on linux/x64 with glibc 2.28 or later.

```sh
bash bench/arena/build.sh        # writes bench/arena/out/agh-linux-x64.tar.gz
```

## Try it without Docker, Harbor or a key

`dry-run.mjs` runs the script of an attempt against a scripted model on this machine. It takes about two
minutes and an existing local build of the CLI.

```sh
pnpm --filter @agnes/cli build:local
node bench/arena/dry-run.mjs packages/cli/dist/local/agnes.mjs
```

It checks what goes over the wire (no thinking field, the output allowance, the provider pin, the reasoning
sent back), that calls are refused without ending the turn, that services stay up after AGH has exited, also
when the time limit ended the turn, and that the evidence is complete. With the build above unpacked, the same
command checks a Linux container: `runtime/node bench/arena/dry-run.mjs agnes.mjs`.

## Run

Needs Docker, Python 3.12 and Harbor 0.24 or later on the machine that runs the tasks, linux/x64 at best: an
arm64 machine emulates the task images and is slower. Its network has to be good. Many graders fetch their
tools from GitHub and PyPI first, and score an attempt 0 when that fails, whatever the model did.

```sh
export OPENAI_BASE_URL=...       # an OpenAI-compatible address
export AGH_BENCH_API_KEY=...     # only ever in the environment
export MODEL=deepseek-v4.1-flash-1017

bash bench/arena/run.sh smoke    # five tasks, one attempt each
bash bench/arena/run.sh full     # every task, four attempts each, as one job
```

`full` is one Harbor job on the published dataset. Do not assemble a round from several jobs: a submission is
one job. When it stops, go on with the same job; attempts that have a result are kept:

```sh
bash bench/arena/run.sh resume bench/arena/jobs/<job>
bash bench/arena/run.sh summary bench/arena/jobs/<job>
```

Anything after the word is passed on to Harbor. Two error types stand for faults that say nothing about the
model, and `resume` runs only those attempts again:

```sh
bash bench/arena/run.sh resume bench/arena/jobs/<job> -f EndpointFault -f SetupFault -f CancelledError
```

`EndpointFault`: the endpoint failed or never answered. `SetupFault`: the turn never started. Say in the
submission what was run again. Any other error, and a turn that was blocked or ran out of time or steps, is a
result: running an attempt again because of its result is not allowed.

Without a key or an address nothing starts. Neither is in the job's configuration, in a process list or in the
environment of the turn. AGH keeps the key in its own store in the container while the turn runs, where the
model can read it like any other file. So the key is taken out of everything an attempt leaves, as
`[key removed]`, and `summary` says when that was needed. Use a key with a spending limit and replace it after
the round.

| Variable | Default | |
|---|---|---|
| `MODEL` | `deepseek-v4.1-flash-1017` | As the endpoint names it |
| `OPENROUTER_PROVIDER` | none | The one provider that may serve an OpenRouter request, with no fallback |
| `CONCURRENCY`, `ATTEMPTS` | 4, 4 | Attempts at a time, attempts for each task (`smoke`: 1) |
| `CONTEXT_WINDOW`, `MAX_OUTPUT_TOKENS` | 1048576, 131072 | What the account declares for the model |
| `IMAGE_INPUT` | 1 | 0 for a model that takes no pictures |
| `THINKING_LEVELS` | none | Only for a model name AGH does not know, see below |
| `DATASET` | the published dataset | Another one, or a folder of tasks to try things out |
| `JOBS_DIR`, `JOB_NAME`, `ARTIFACT`, `HARBOR_BIN` | | Where things are |

**Thinking.** No request carries a thinking field, so the provider's default depth applies; a proxy in between
must not add one. The reasoning of each reply goes back with the next request. AGH does that for the model names
it knows, DeepSeek V4 among them. For another name, such as a gateway's alias, set `THINKING_LEVELS` to the
levels the model has, for example `max`: that turns it on and by itself still sends no field. One reply of a
model AGH does not know is held to 65,536 output tokens.

**Credits.** The account declares no price for the model, so the preset's credit limit never ends a turn. Take
the cost of a round from the provider's bill.

## One attempt

`arena/attempt.sh` runs in the task's container. It registers the model, copies `interceptor/` to
`$AGH_HOME/plugins/independent-work`, checks that both of its plugins are enabled, and starts:

```sh
agh -p --mode stream-json --standalone --keep-background-jobs --allow-bulk-delete --preset minimal \
  --permission full-access --timeout <seconds> --prompt-file <instruction>
```

`--allow-bulk-delete`: under full access AGH asks a person before it deletes several files at once. Nobody is
there, so without the flag every `rm -rf build && make` would be refused. Deleting the root or the home folder
stays refused.

`<seconds>` is the task's own agent time limit less the time already used and 45 seconds for the export. If the
limit cannot be read, the attempt does not start. The agent folder of an attempt then holds:

| File | |
|---|---|
| `agh-stream.jsonl` | The log: every message, call and result, the build and the preset in its first line |
| `exit.json` | How the turn ended and with which error, the limit it had, replies, how long the last request had waited, refused calls, whether the interceptor was loaded |
| `system-prompt.txt` | The system prompt, written only if it has the hash the log carries |
| `trajectory.json` | The same run as an ATIF trajectory, with every text the harness sent |
| `model-requests.tar.gz` | The requests as AGH stored them, at most 16 MiB or 128 calls of a session, the latest ones. **Private**: do not publish |

`summary` lists the attempts that need a look: an error, a grader that shows no test result, a turn that ended
waiting for the model, a key the model has read, no proof of the interceptor or of the system prompt, refused
calls. It also says when the attempts of a job come from several builds or were given several system prompts.

`trajectory.json` counts every request that was paid for. A summary and a reply that was cut have no message in
the conversation, so each has a step of its own with nothing but its tokens.

## What the interceptor refuses

A call that would run, install, fetch or hand on a chess engine (Stockfish, Fairy-Stockfish, Leela/Lc0, GNU
Chess, Crafty) or use the library calls that start one, and a call that would query a search engine, a code
search, a vulnerability database, a GitHub issue or pull request page, or a site or repository that holds the
tasks, and one that sends a position to an engine online. It
reads what a shell command executes, including here-documents, inline interpreter code and scripts it writes,
and what is written or edited into a program. The names are in `interceptor/policy.mjs`.

Names in documents, comments, search patterns and printed text are not refused, and neither is a command that
asks whether an engine is installed. Asking from inside a program (`shutil.which`) is, because the program gets
the answer. It is a list of names, so a rewritten command gets past it and a site that is not listed
is not refused. Read the trajectories before submitting; the refused calls are in them.

The model gets one of two replies, the same for every task, followed by a line AGH adds to every refusal of an
extension:

- `Not run: this session does not allow a chess engine such as Stockfish. Leave the engine out and run the rest
  again. Libraries that are not engines are allowed.`
- `Not run: this session does not allow looking up the task, its tests, its answer, or the specific bug or
  vulnerability online. Use the files provided and your own analysis; downloading software and data the task needs
  is fine.`

AGH ends a turn as blocked when one extension refuses the same call three times in a row. The package therefore
has two plugins that take turns.

## What a submission declares

- The harness is AGH at the commit in the log, with its shipped `minimal` preset and the interceptor above. The
  interceptor is not part of AGH.
- Two texts of the preset were written after studying failed attempts at this benchmark's own tasks: the
  delivery check (`packages/code/prompts/delivery-check.md`), and the rules about following the stated steps and
  adding none, which are the last paragraphs of the unattended-run note
  (`packages/core/src/execution/turn/unattended-policy.ts`). They are sent on every task in the same words; no
  text is chosen by what a task says.
- The thinking depth is the provider's default; the model, the provider and whether it was pinned.
- The log carries the system prompt as a hash. Publish `system-prompt.txt` of one attempt beside the logs; it is
  the same for all of them unless the summary says otherwise.
- The time limit given to a turn is the task's own, less the start and 45 seconds. AGH tells the model the limit
  and, near its end, the time that is left; these messages are in the log.
- Attempts that were run again, and why.

## Checking a published run

```sh
# The system prompt belongs to the log.
node bench/system-prompt.mjs agh-stream.jsonl system-prompt.txt checked/
{ printf 'turn\n'; cat system-prompt.txt; } | shasum -a 256     # = prompt_prefix_hash in request/header

# Every text the harness sent is in the trajectory.
node bench/trajectory.mjs agh-stream.jsonl trajectory.json
```

`trajectory.mjs <log> <trajectory.json> <new file>` adds those texts to a trajectory another adapter made. Both
scripts read `.gz` logs. Neither removes anything private: read a log before publishing it.

## What the log does not hold

- The system prompt, only its hash.
- Pictures: their type, size and hash are there, and which ones went with a request, not the picture.
- The whole of a long output: the log has the shortened text the model got.
- Requests the provider refused for a passing reason and AGH sent again unchanged, and which provider served a
  request.
- Three replacements AGH makes while it builds a request: imitations of its own tags, invisible characters, and a
  link to a picture or a saved output, which the model sees as `[resource <address>]`. The log keeps the text as it
  was and the address.
