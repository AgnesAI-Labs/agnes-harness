# RSI on Terminal-Bench 2.0 (live, in the task container)

Runs AGH as the tb-pk harness does (`agh -p`, full access, one route) in two arms on the same build:
`off` (memory automatic, task experience off, fresh home every attempt) and `on` (memory automatic, task
experience on with automatic reviews, the end-of-task review saved to the workspace after `-p` returns, and
the AGH home plus `/app/.agh` carried from one attempt of a task to the next).

Files (copied to the eval host `~/tb-pk`, `agents/` and `rsi/`):

- `build-agh.sh <commit>`: the linux-x64 SEA tarball of a commit, as CI's SEA job builds it.
- `tbrsi_agents.py`: the Harbor agent (subclass of tb-pk's `AghAgent`).
- `home-init.sh`, `rsi-setup.sh`: run in the container; a fresh home with the tb-pk profile, then the daemon,
  memory settings and (on) the review key and task-experience settings, as a user sets them.
- `reviewproxy.py`: the review gateway. The host only offers its listed review gateways; the container
  `tbrsi-reviewproxy` (runs this file) joins each trial's network as `api.llm.sg`, terminates TLS with a local
  CA the agent trusts (`NODE_EXTRA_CA_CERTS`) and passes requests on to the evaluation gateway.
- `tbrsi-run.sh <arm> <job> <task>`, `tbrsi-drive.sh <lane> <task>...`: one trial; one lane of trials
  (attempts 1..3, off then on per task).
