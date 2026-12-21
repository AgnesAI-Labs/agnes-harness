"""Harbor installed-agent adapter for Agnes Harness (AGH) on FrontierHarness Arena Lite 25.

Defaults are locked to the Arena Lite 25 `lean` benchmark configuration:
  - preset = 'lean'
  - thinking = 'off' (omits `reasoning_effort` / `thinking` on the wire so the endpoint uses its
    native default reasoning budget; external `--effort` / `reasoning_effort` / `thinking` kwargs
    are ignored under `preset='lean'` unless `force_thinking=true` is explicitly set)
  - time_limit = 'task' (passes the task's actual timeout minus setup/export margin via `--timeout`)
  - context_window = 1048576, max_output_tokens = 131072
  - permission = 'full-access' (the Harbor task Docker container is the sandbox boundary)
"""

import json
import os
from pathlib import Path
import re
import tomllib

from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template

STATE = '/tmp/agh'
AGH_ROOT = '/opt/agh'
DEFAULT_ARTIFACT = Path(__file__).resolve().parent / 'out' / 'agh-linux-x64.tar.gz'

APT_PARITY = """export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y curl xz-utils ca-certificates git
"""

INSTALL = f"""mkdir -p /opt
tar -xzf {STATE}/agh.tar.gz -C /opt
rm {STATE}/agh.tar.gz
printf '#!/bin/sh\\nexec {AGH_ROOT}/runtime/node {AGH_ROOT}/agnes.mjs "$@"\\n' > /usr/local/bin/agh
chmod +x /usr/local/bin/agh
agh --version
"""

# Pre-unpack AGH's bundled plugins (~100 MB) during agent setup so setup time is never charged
# against the agent's execution clock.
WARMUP = f"""export AGH_HOME={STATE}/home
end=$(( $(date +%s) + 600 ))
until agh daemon start >/dev/null 2>&1; do
  [ "$(date +%s)" -lt "$end" ] || {{ echo "agh daemon did not start within 10 minutes" >&2; exit 3; }}
done
agh daemon status
agh daemon stop >/dev/null 2>&1 || true
"""

RUN = f"""set -uo pipefail
export AGH_HOME={STATE}/home
mkdir -p "$LOGS"
umask 077
MODEL="$MODEL" {AGH_ROOT}/runtime/node -e '
  const e = process.env
  process.stdout.write(JSON.stringify({{
    providerId: "openai-compatible", accountId: "bench", label: "bench gateway",
    baseUrl: e.OPENAI_BASE_URL, model: e.MODEL, models: [{{
      id: e.MODEL, name: e.MODEL, limitsUserOverride: true,
      contextWindow: Number(e.CONTEXT_WINDOW), maxTokens: Number(e.MAX_OUTPUT_TOKENS),
    }}],
    makeDefault: true, ...(e.OPENAI_API_KEY ? {{ apiKey: e.OPENAI_API_KEY }} : {{}}),
  }}))' > {STATE}/account.json
saved=
for i in 1 2 3 4 5 6; do
  if agh api config.save --params - --json <{STATE}/account.json >"$LOGS/config-save.json" 2>"$LOGS/config-save.err"; then saved=1; break; fi
  sleep 3
done
rm -f {STATE}/account.json
umask 022
if [ -z "$saved" ]; then
  tail -n 20 "$AGH_HOME"/data/audit/configuration.jsonl >"$LOGS/config-audit.jsonl" 2>/dev/null || true
  agh api config.get --json >"$LOGS/config-get.json" 2>&1 || true
  ls -la "$AGH_HOME" "$AGH_HOME/data" >"$LOGS/home-listing.txt" 2>&1 || true
  id >>"$LOGS/home-listing.txt" 2>&1
  cat "$LOGS/config-save.err" >&2; exit 2
fi
if [ "$THINKING" = off ] && [ -n "$THINKING_LEVELS" ]; then
  agh daemon stop >/dev/null 2>&1 || true
  MODEL="$MODEL" {AGH_ROOT}/runtime/node -e '
    const fs = require("fs"), path = require("path"), e = process.env
    const dir = path.join(e.AGH_HOME, "profiles")
    let patched = 0
    for (const profile of fs.readdirSync(dir)) {{
      const file = path.join(dir, profile, "configuration.json")
      if (!fs.existsSync(file)) continue
      const config = JSON.parse(fs.readFileSync(file, "utf8"))
      for (const account of config.accounts ?? []) for (const model of account.models ?? []) {{
        if (model.id !== e.MODEL) continue
        model.thinkingEfforts = Object.fromEntries(e.THINKING_LEVELS.split(",").map((level) => [level, level]))
        patched++
      }}
      fs.writeFileSync(file, JSON.stringify(config))
    }}
    if (!patched) {{ console.error("thinking levels: model row not found"); process.exit(2) }}
  ' || exit 2
fi
if [ "$THINKING" != off ]; then
  agh daemon stop >/dev/null 2>&1 || true
  MODEL="$MODEL" {AGH_ROOT}/runtime/node -e '
    const fs = require("fs"), path = require("path"), e = process.env
    const dir = path.join(e.AGH_HOME, "profiles")
    let patched = 0
    for (const profile of fs.readdirSync(dir)) {{
      const file = path.join(dir, profile, "configuration.json")
      if (!fs.existsSync(file)) continue
      const config = JSON.parse(fs.readFileSync(file, "utf8"))
      for (const account of config.accounts ?? []) for (const model of account.models ?? []) {{
        if (model.id !== e.MODEL) continue
        model.thinkingEfforts = {{ [e.THINKING]: e.THINKING }}
        model.defaultSettings = {{ ...model.defaultSettings, thinking: e.THINKING }}
        patched++
      }}
      fs.writeFileSync(file, JSON.stringify(config))
    }}
    if (!patched) {{ console.error("thinking override: model row not found"); process.exit(2) }}
  ' || exit 2
fi
# Restart the daemon under umask 022 so files created by agent commands are 0644 (readable by
# verifiers running under non-root users) rather than inheriting 077 from account.json setup.
umask 022
agh daemon stop >"$LOGS/daemon-restart.log" 2>&1 || true
end=$(( $(date +%s) + 120 ))
until agh daemon start >>"$LOGS/daemon-restart.log" 2>&1; do
  [ "$(date +%s)" -lt "$end" ] || {{ echo "agh daemon did not restart within 2 minutes" >&2; break; }}
done
usage="$(agh --help 2>/dev/null)"
case "$usage" in
  *'--prompt-file <'*) prompt=(--prompt-file {STATE}/instruction.txt) ;;
  *) prompt=(--prompt "$(cat {STATE}/instruction.txt)") ;;
esac
limit=
if [ -n "${{TIME_LIMIT_S:-}}" ]; then
  left=$((TIME_LIMIT_S - SECONDS - 45))
  [ "$left" -ge 60 ] && limit=$left
fi
agh -p --mode stream-json --permission "$PERMISSION" ${{PRESET:+--preset "$PRESET"}} ${{limit:+--timeout "$limit"}} "${{prompt[@]}}" \\
  </dev/null 2>"$LOGS/stderr.log" | tee "$LOGS/stdout.log"
status=${{PIPESTATUS[0]}}
cat "$LOGS/stderr.log" >&2
session="$(sed -n 's/^Session: //p' "$LOGS/stderr.log" | head -n 1)"
if [ -n "$session" ]; then
  agh export "$session" --format agnes -o "$LOGS/session.agnes.jsonl" >/dev/null 2>"$LOGS/export.err" || true
fi
if [ -z "$session" ]; then
  for f in runtime daemon host; do
    grep -v -E '"extension\\.(loaded|registered)"' "$AGH_HOME/data/audit/$f.jsonl" 2>/dev/null | tail -n 40 >"$LOGS/start-audit-$f.jsonl" || true
  done
  for f in $(ls -t "$AGH_HOME"/diagnostics/* 2>/dev/null | head -n 3); do tail -c 20000 "$f" >"$LOGS/start-diag-$(basename "$f")" 2>/dev/null || true; done
  uptime >"$LOGS/start-load.txt" 2>&1 || true
fi
# Leave the daemon running so background services started by the agent survive into verification.
if [ -n "$limit" ] && [ "$status" = 124 ]; then echo "$limit" >"$LOGS/time-limit-reached"; exit 0; fi
exit "$status"
"""

# Matches `packages/ai/src/known-models.ts` so AGH enables `thinkingReplay: 'native'` and full output
# token caps without sending `reasoning_effort` on the wire.
KNOWN_MODEL = re.compile(
    r'^(?:(?:deepseek|z-ai|zai|zhipuai|moonshotai|qwen|alibaba|anthropic|google|openai)/)?'
    r'(?:deepseek-v4(?:\.1)?-(?:flash|pro)(?:-\d{4,8})?|deepseek-v4\.1-flash-.+|glm-5.*|kimi-k[23].*|qwen3.*|'
    r'claude-.*|gemini-.*|gpt-[56].*)$',
    re.I,
)


def _is_truthy(value: object) -> bool:
    return str(value).strip().lower() in ('true', '1', 'yes')


class AghAgent(BaseInstalledAgent):
    def __init__(
        self,
        *args,
        artifact: str = '',
        permission: str = 'full-access',
        apt_parity: bool | str = True,
        thinking: str = 'off',
        context_window: int | str = 1048576,
        max_output_tokens: int | str = 131072,
        preset: str = 'lean',
        allow_unknown_model: bool | str = False,
        time_limit: str = 'task',
        thinking_levels: str = '',
        reasoning_effort: str | None = None,
        effort: str | None = None,
        force_thinking: bool | str = False,
        **kwargs,
    ):
        super().__init__(*args, **kwargs)
        self._artifact = Path(artifact) if artifact else DEFAULT_ARTIFACT
        if not self._artifact.is_file():
            raise FileNotFoundError(
                f'AGH Linux artifact not found: {self._artifact}. Run `bash tools/arena-lite25/build.sh` first.'
            )
        if not self.model_name:
            raise ValueError('pass the model with -m, e.g. -m deepseek-v4.1-flash-1017')
        model = self.model_name.split('/', 1)[-1] if self.model_name.startswith('openai/') else self.model_name
        if not KNOWN_MODEL.match(model) and not _is_truthy(allow_unknown_model):
            raise ValueError(
                f'AGH does not recognise model id {model!r}: without a known model id it would drop reasoning '
                'replay and cap output at 65,536 tokens. Pass a known id (e.g. deepseek-v4.1-flash-1017, '
                'glm-5.3-flash, glm-5.3, kimi-k3), or pass --ak allow_unknown_model=true --ak thinking_levels=max.'
            )
        self._preset = str(preset)
        if time_limit not in ('', 'task'):
            raise ValueError("time_limit must be '' or 'task'")
        self._time_limit = time_limit
        self._permission = permission

        requested = str(
            thinking if str(thinking).strip() not in ('', 'off') else (reasoning_effort or effort or 'off')
        ).strip() or 'off'
        if self._preset == 'lean' and not _is_truthy(force_thinking):
            if requested != 'off':
                self.logger.info(
                    'lean preset omits reasoning_effort on the wire; ignoring requested effort %r '
                    '(pass --ak force_thinking=true to send an explicit effort)',
                    requested,
                )
            self._thinking = 'off'
        else:
            self._thinking = requested

        self._thinking_levels = str(thinking_levels)
        self._context_window = str(context_window)
        self._max_output_tokens = str(max_output_tokens)
        self._apt_parity = str(apt_parity).strip().lower() not in ('false', '0', 'no')

    @staticmethod
    def name() -> str:
        return 'agh'

    async def _write(self, environment, name: str, content: str) -> None:
        await self._upload_config_text(environment, content=content, remote_path=f'{STATE}/{name}', filename=name)

    async def install(self, environment) -> None:
        await self.exec_as_root(environment, f'mkdir -p {STATE} && chmod 777 {STATE}')
        await environment.upload_file(self._artifact, f'{STATE}/agh.tar.gz')
        script = 'set -euo pipefail\n' + (APT_PARITY if self._apt_parity else '') + INSTALL
        await self._write(environment, 'install.sh', script)
        await self.exec_as_root(environment, f'bash {STATE}/install.sh')
        await self._write(environment, 'warmup.sh', WARMUP)
        await self.exec_as_agent(environment, f'bash {STATE}/warmup.sh')

    def _task_time_limit(self) -> int | None:
        try:
            config = json.loads((self.logs_dir.parent / 'config.json').read_text())
            agent = config.get('agent') or {}
            seconds = agent.get('override_timeout_sec')
            if seconds is None:
                with open(Path(config['task']['path']) / 'task.toml', 'rb') as f:
                    seconds = tomllib.load(f)['agent']['timeout_sec']
            if agent.get('max_timeout_sec') is not None:
                seconds = min(seconds, agent['max_timeout_sec'])
            seconds *= config.get('agent_timeout_multiplier') or config.get('timeout_multiplier') or 1
            return int(seconds)
        except (OSError, KeyError, TypeError, ValueError):
            return None

    @with_prompt_template
    async def run(self, instruction, environment, context) -> None:
        limit = self._task_time_limit() if self._time_limit == 'task' else None
        await self._write(environment, 'instruction.txt', instruction)
        await self._write(environment, 'run.sh', RUN)
        host_api_key = os.environ.get('AGH_BENCH_API_KEY') or os.environ.get('OPENAI_API_KEY')
        host_base_url = os.environ.get('OPENAI_BASE_URL')
        await self.exec_as_agent(
            environment,
            f'bash {STATE}/run.sh',
            env={
                'LOGS': self.environment_logs_dir.as_posix(),
                'MODEL': self.model_name.split('/', 1)[-1] if self.model_name.startswith('openai/') else self.model_name,
                'PERMISSION': self._permission,
                'PRESET': self._preset,
                'THINKING': self._thinking,
                'THINKING_LEVELS': self._thinking_levels,
                'CONTEXT_WINDOW': self._context_window,
                'MAX_OUTPUT_TOKENS': self._max_output_tokens,
                **({'TIME_LIMIT_S': str(limit)} if limit else {}),
                **({'OPENAI_BASE_URL': host_base_url} if host_base_url else {}),
                # Pass the API key via runtime exec env rather than `--ae` so Harbor never writes
                # secrets into the saved `config.json` job record.
                **({'OPENAI_API_KEY': host_api_key} if host_api_key else {}),
            },
        )

    def populate_context_post_run(self, context) -> None:
        export = self.logs_dir / 'session.agnes.jsonl'
        if not export.is_file():
            return
        totals = {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0, 'reasoning': 0}
        calls = tools = unanswered = 0
        for line in export.read_text(errors='replace').splitlines():
            if '"cost/ledger"' in line:
                data = json.loads(line).get('data') or {}
                if data.get('interrupted') and not data.get('response'):
                    unanswered += 1
                    continue
                tokens = data.get('tokens') or {}
                calls += 1
                for key in totals:
                    totals[key] += int(tokens.get(key) or 0)
            elif '"type":"tool/call"' in line:
                tools += 1
        context.n_input_tokens = totals['input'] + totals['cacheRead']
        context.n_cache_tokens = totals['cacheRead']
        context.n_output_tokens = totals['output']
        context.metadata = {
            **(context.metadata or {}),
            'model_calls': calls,
            'tool_calls': tools,
            'tokens': totals,
            'unanswered_calls': unanswered,
        }


CustomAgent = AghAgent
__all__ = ['AghAgent', 'CustomAgent']
