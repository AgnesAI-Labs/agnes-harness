# Session jobs

One session/lane registry owns the commands the `shell` tool starts, the background tasks they become, human terminals and child-agent views.

Every `shell` call is a new process: bash where bash is installed, otherwise `sh`; PowerShell on a PowerShell session. It starts in the workspace directory with standard input closed and no terminal, and nothing carries over between calls. Standard output and standard error are one stream in the order written. The result ends with `[exit N in Xs]`; a non-zero status is the command's own answer and not a failed call. Pagers, editors and colour are turned off through the environment, and the bundled ripgrep directory is added to the end of `PATH`.

All output of a command is written to a plain file under the profile's `tmp/sessions/<session>/tasks/`, up to 64 MiB. A result that is over the output limit keeps its beginning and end, cut on line boundaries, and names that file; `read` and later commands can open it. The files are removed when the session closes.

A command becomes a background task, named `t1`, `t2`, ... in the order tasks appear, in three ways: `background: true`, still running at `timeout` (seconds, default from the preset's tool timeout, at most 600), or leaving processes running with `&`. When a task ends, the model's next request carries its result once, as untrusted data: status, exit code, the end of the output and the file path. No tool lists or polls tasks. `stop` ends a task early (SIGTERM to the process group, SIGKILL after 3 seconds), returns the end of its output, and says so when the task had already ended or the id is unknown. It also stops a child agent by its id.

The registry retains 128 jobs per session/lane, evicting ended entries first. Tasks survive calls and turns. With `agh -p --keep-background-jobs`, the CLI detaches from the daemon-owned session when the turn ends. Session shutdown, extension revocation and provider disposal stop every process.

`services.ts` defines `jobs.read` (query) and `jobs.control` (journaled effect) for a client that shows a jobs panel or a human terminal: list and read jobs, run a command, and open, write to, resize, signal and close a PTY under the selected sandbox preset. The model has no terminal tools.

See [default tools](../../../../docs/reference/default-tools.md).
