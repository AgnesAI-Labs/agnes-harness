"""Harbor agent for the RSI (task experience) evaluation on Terminal-Bench 2.0.

The same AGH command line as tbpk_agents.AghAgent (one `agh -p` with full access, same profile and route),
with these differences, the same in both arms:
  - memory is set to automatic with user memory read (the memory settings page), and the daemon is started
    on its own before `-p` (a fresh home here can take longer than the CLI's readiness deadline);
  - AGH's own `--timeout` is the task's agent limit, and Harbor's agent limit is raised by a multiplier, so
    AGH gets the task's full budget and the work around it (daemon start, review, copying the home) fits in
    the rest; when the setup does not take (setup-failed), the agent does not run and the trial is redone;
  - the review gateway proxy (container `tbrsi-reviewproxy`) joins the trial's network as `api.llm.sg`,
    and AGH trusts its CA (NODE_EXTRA_CA_CERTS). The off arm sends nothing there.
Arm `on` (TBRSI_ARM=on) also turns task experience on with automatic reviews, asks for the end-of-task review
saved to the workspace after `-p` returns (`/refine --workspace`, as the user), and keeps the AGH home and
/app/.agh between attempts of the same task: TBRSI_STATE_DIR/<task>/ holds them on the host.
Env (host): TB_MODEL_BASE_URL, TB_MODEL_API_KEY, TB_MODEL_ID, RSI_EVAL_REVIEW_API_KEY, RSI_EVAL_REVIEW_MODEL,
TBPK_AGH_TARBALL, TBRSI_ARM, TBRSI_STATE_DIR, TBRSI_DIR (setup scripts and CA).
"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

from harbor.agents.installed.base import with_prompt_template
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

from tbpk_agents import REMOTE, AghAgent, _model, _task_timeout_sec

RSI_DIR = Path(os.environ.get("TBRSI_DIR", str(Path.home() / "tb-pk" / "rsi")))
PROXY = "tbrsi-reviewproxy"
DOCKER = shutil.which("docker") or "/usr/local/bin/docker"


def _docker(*args: str) -> str:
    return subprocess.run([DOCKER, *args], capture_output=True, text=True, timeout=60).stdout.strip()


def _project(environment: BaseEnvironment) -> str:
    from harbor.environments.docker.docker import _sanitize_docker_compose_project_name

    return _sanitize_docker_compose_project_name(environment.session_id)


class AghRsiAgent(AghAgent):
    @staticmethod
    def name() -> str:
        return "agh-rsi"

    def _arm(self) -> str:
        return os.environ.get("TBRSI_ARM", "off")

    def _task(self, environment: BaseEnvironment) -> str:
        return Path(environment.environment_dir).parent.name

    def _networks(self, environment: BaseEnvironment) -> list[str]:
        out = _docker("network", "ls", "--filter", f"label=com.docker.compose.project={_project(environment)}",
                      "--format", "{{.Name}}")
        return [n for n in out.splitlines() if n]

    async def install(self, environment: BaseEnvironment) -> None:
        await super().install(environment)
        for name in ("rsi-setup.sh", "home-init.sh"):
            await environment.upload_file(RSI_DIR / name, f"{REMOTE}/{name}")
        await environment.upload_file(RSI_DIR / "ca.crt", f"{REMOTE}/rsi-ca.crt")
        nets = self._networks(environment)
        for net in nets:
            _docker("network", "connect", "--alias", "api.llm.sg", net, PROXY)
        (Path(self.logs_dir) / "rsi-networks.txt").write_text("\n".join(nets) + "\n")

    def _disconnect(self, environment: BaseEnvironment) -> None:
        for net in self._networks(environment):
            _docker("network", "disconnect", "-f", net, PROXY)

    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        try:
            await self._run(instruction, environment)
            await self._keep_state(environment)
        finally:
            self._disconnect(environment)

    def _state(self, environment: BaseEnvironment) -> Path:
        return Path(os.environ["TBRSI_STATE_DIR"]) / self._task(environment)

    async def _keep_state(self, environment: BaseEnvironment) -> None:
        """On arm: the home and /app/.agh this attempt left become the next attempt's start. The files are
        fetched from the container here: Harbor copies /logs/agent out only after the agent phase."""
        if self._arm() != "on":
            return
        logs = Path(self.logs_dir)
        state = self._state(environment)
        state.mkdir(parents=True, exist_ok=True)
        check = await self.exec_as_root(
            environment,
            command="test -f /logs/agent/saved-ok && echo SAVED; test -f /logs/agent/app-agh.tgz && echo APP; true",
        )
        flags = getattr(check, "stdout", "") or ""
        if "SAVED" not in flags:
            (logs / "state-not-kept").write_text("the attempt did not finish its save; the next one starts from the earlier state\n")
            return
        await environment.download_file("/logs/agent/agh-home.tgz", state / ".agh-home.tgz.tmp")
        os.replace(state / ".agh-home.tgz.tmp", state / "agh-home.tgz")
        if "APP" in flags:
            await environment.download_file("/logs/agent/app-agh.tgz", state / ".app-agh.tgz.tmp")
            os.replace(state / ".app-agh.tgz.tmp", state / "app-agh.tgz")
        else:
            (state / "app-agh.tgz").unlink(missing_ok=True)
        (state / "last-job.txt").write_text(str(logs) + "\n")

    async def _run(self, instruction: str, environment: BaseEnvironment) -> None:
        base, key, model = _model()
        arm = self._arm()
        timeout = _task_timeout_sec(environment) or 900
        restored = False
        if arm == "on":
            state = self._state(environment)
            if (state / "agh-home.tgz").is_file():
                await environment.upload_file(state / "agh-home.tgz", f"{REMOTE}/agh-home.tgz")
                if (state / "app-agh.tgz").is_file():
                    await environment.upload_file(state / "app-agh.tgz", f"{REMOTE}/app-agh.tgz")
                restored = True
        prompt_file = await self._upload_text(environment, "instruction.txt", instruction)
        q = lambda s: "'" + s.replace("'", "'\\''") + "'"  # noqa: E731
        command = f"""
export AGH_HOME=/tmp/agh-home NODE_EXTRA_CA_CERTS={REMOTE}/rsi-ca.crt TBRSI_ARM={arm} L=/logs/agent
A="--profile local-dev --permission full-access"
{"tar -xzf " + REMOTE + "/agh-home.tgz -C /tmp && rm " + REMOTE + "/agh-home.tgz && echo restored-home > $L/restored; [ -f " + REMOTE + "/app-agh.tgz ] && mkdir -p /app && tar -xzf " + REMOTE + "/app-agh.tgz -C /app && rm " + REMOTE + "/app-agh.tgz;" if restored else "TB_BASE=" + q(base) + " TB_MODEL=" + q(model) + " sh " + REMOTE + "/home-init.sh;"}
mkdir -p $L/before $L/after
cp -r $AGH_HOME/memory $L/before/ 2>/dev/null; ls -R /app/.agh > $L/before/app-agh.txt 2>/dev/null
bash {REMOTE}/rsi-setup.sh > $L/rsi-setup.log 2>&1
# A setup that did not take (setup-failed) runs no agent and keeps no state: the driver redoes the trial.
if [ ! -f $L/setup-failed ]; then
date -u +%s > $L/agh-start
agh -p "$(cat {prompt_file})" $A --model primary=agrouter/{q(model)} --mode stream-json --timeout {timeout} > $L/agh.jsonl 2> $L/agh.err
echo $? > $L/exit-code
date -u +%s > $L/agh-end
if [ "$TBRSI_ARM" = on ]; then
  S=$(tail -n 5 $L/agh.jsonl | grep -o '"sessionId":"[^"]*"' | tail -1 | cut -d'"' -f4)
  if [ -n "$S" ]; then
    printf '{{"sessionId":"%s","saveTo":"workspace","allowUnpriced":true}}' "$S" | timeout 120 agh api session.refine --params - $A > $L/refine.log 2>&1
    # Wait for the review and its save: the session's last seq stops moving (or 240 s).
    prev=""; same=0
    for i in $(seq 1 48); do
      sleep 5
      cur=$(timeout 20 agh sessions show "$S" --json $A 2>/dev/null | grep -o '"lastSeq":[0-9]*')
      if [ "$cur" = "$prev" ]; then same=$((same + 1)); else same=0; fi
      prev=$cur
      [ $i -ge 4 ] && [ $same -ge 3 ] && break
    done
    echo "waited $((i * 5))s $cur" >> $L/refine.log
  fi
fi
date -u +%s > $L/review-end
timeout 60 agh daemon stop --profile local-dev > /dev/null 2>&1; sleep 2
cp -r $AGH_HOME/memory $L/after/ 2>/dev/null; ls -R /app/.agh > $L/after/app-agh.txt 2>/dev/null
cp $AGH_HOME/data/sessions.db $L/sessions.db 2>/dev/null
if [ "$TBRSI_ARM" = on ]; then
  if tar -czf $L/agh-home.tgz -C /tmp agh-home; then
    [ -d /app/.agh ] && tar -czf $L/app-agh.tgz -C /app .agh
    touch $L/saved-ok
  fi
fi
fi
true
"""
        env = {"AGNES_SECRET_TB_PK_KEY": key}
        if arm == "on":
            env["TBRSI_REVIEW_KEY"] = os.environ["RSI_EVAL_REVIEW_API_KEY"]
            env["TBRSI_REVIEW_MODEL"] = os.environ.get("RSI_EVAL_REVIEW_MODEL", model)
        await self.exec_as_agent(environment, command=command, env=env)
