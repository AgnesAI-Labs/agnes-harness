"""Harbor agent that runs AGH with its shipped `minimal` preset; attempt.sh does the work in the container.

The key comes from AGH_BENCH_API_KEY (or OPENAI_API_KEY) and the address from OPENAI_BASE_URL, both of
the process that runs Harbor. They are passed with the command that starts the attempt, so neither is in
the job's configuration.
"""

import json
import os
import re
import tomllib
from pathlib import Path

from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template

STATE = '/tmp/agh'
ROOT = '/opt/agh'
HERE = Path(__file__).resolve().parent
DEFAULT_ARTIFACT = HERE / 'out' / 'agh-linux-x64.tar.gz'

# The first start of a home unpacks the bundled plugins. Doing it here keeps it out of the agent's time.
INSTALL = f"""set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y curl xz-utils ca-certificates git
mkdir -p /opt
tar -xzf {STATE}/agh.tar.gz -C /opt
rm {STATE}/agh.tar.gz
printf '#!/bin/sh\\nexec {ROOT}/runtime/node {ROOT}/agnes.mjs "$@"\\n' > /usr/local/bin/agh
chmod +x /usr/local/bin/agh
agh --version
"""
WARMUP = f"""export AGH_HOME={STATE}/home
end=$(( $(date +%s) + 600 ))
until agh daemon start >/dev/null 2>&1; do
  [ "$(date +%s)" -lt "$end" ] || {{ echo "agh did not start within 10 minutes" >&2; exit 3; }}
done
agh daemon stop >/dev/null 2>&1 || true
"""

# The names packages/ai/src/known-models.ts knows. For these AGH sends a reply's reasoning back and allows
# the declared output; under any other name the output of one reply is held to 65,536 tokens.
KNOWN_MODEL = re.compile(
    r'^(?:(?:deepseek|z-ai|zai|zhipuai|moonshotai|qwen|alibaba|anthropic|google|openai)/)?'
    r'(?:deepseek-v4(?:\.1)?-(?:flash|pro)(?:-\d{4,8})?|deepseek-v4\.1-flash-.+|glm-5.*|kimi-k[23].*|qwen3.*|'
    r'claude-.*|gemini-.*|gpt-[56].*)$',
    re.I,
)


def _task_folder(task: dict) -> Path:
    """Where the files of a task are: a local folder, or Harbor's copy of a task from a dataset."""
    if task.get('path') and (Path(task['path']) / 'task.toml').is_file():
        return Path(task['path'])
    from harbor.models.trial.config import TaskConfig

    return Path(TaskConfig.model_validate(task).get_local_path())


class AghAgent(BaseInstalledAgent):
    # attempt.sh writes trajectory.json from the log.
    SUPPORTS_ATIF = True

    def __init__(
        self,
        *args,
        artifact: str = '',
        context_window: int | str = 1048576,
        max_output_tokens: int | str = 131072,
        image_input: int | str = 1,
        openrouter_provider: str = '',
        thinking_levels: str = '',
        **kwargs,
    ):
        super().__init__(*args, **kwargs)
        self._artifact = Path(artifact) if artifact else DEFAULT_ARTIFACT
        if not self._artifact.is_file():
            raise FileNotFoundError(f'no AGH build at {self._artifact}: run bash bench/arena/build.sh')
        if not self.model_name:
            raise ValueError('pass the model with -m')
        self._model = self.model_name.removeprefix('openai/')
        if not KNOWN_MODEL.match(self._model) and not thinking_levels:
            raise ValueError(
                f'AGH does not know the model name {self._model!r}: it would not send the reasoning of a reply '
                'back. Use a name it knows, or declare the levels the model has, e.g. thinking_levels=max.'
            )
        self._settings = {
            'CONTEXT_WINDOW': str(context_window),
            'MAX_OUTPUT_TOKENS': str(max_output_tokens),
            'IMAGE_INPUT': str(int(image_input)),
            'OPENROUTER_PROVIDER': str(openrouter_provider),
            'THINKING_LEVELS': str(thinking_levels),
        }

    @staticmethod
    def name() -> str:
        return 'agh'

    async def _write(self, environment, name: str, content: str) -> None:
        await self._upload_config_text(
            environment, content=content, remote_path=f'{STATE}/{name}', filename=name
        )

    async def install(self, environment) -> None:
        await self.exec_as_root(environment, f'mkdir -p {STATE} && chmod 777 {STATE}')
        await environment.upload_file(self._artifact, f'{STATE}/agh.tar.gz')
        await self._write(environment, 'install.sh', INSTALL)
        await self.exec_as_root(environment, f'bash {STATE}/install.sh')
        await self._write(environment, 'warmup.sh', WARMUP)
        await self.exec_as_agent(environment, f'bash {STATE}/warmup.sh')

    def _time_limit(self) -> int:
        """The agent time limit Harbor applies to this attempt: the task's own unless the job changed it.

        Without it the turn would not know its deadline and Harbor would kill it with nothing exported, so
        an attempt whose limit cannot be read does not start. That is before any request to the model.
        """
        try:
            config = json.loads((self.logs_dir.parent / 'config.json').read_text())
            agent = config.get('agent') or {}
            seconds = agent.get('override_timeout_sec')
            if seconds is None:
                with open(_task_folder(config['task']) / 'task.toml', 'rb') as file:
                    seconds = tomllib.load(file)['agent']['timeout_sec']
            if agent.get('max_timeout_sec') is not None:
                seconds = min(seconds, agent['max_timeout_sec'])
            seconds *= config.get('agent_timeout_multiplier') or config.get('timeout_multiplier') or 1
            return int(seconds)
        except Exception as error:
            raise RuntimeError(f'the time limit of this task could not be read: {error!r}') from error

    @with_prompt_template
    async def run(self, instruction, environment, context) -> None:
        key = os.environ.get('AGH_BENCH_API_KEY') or os.environ.get('OPENAI_API_KEY')
        address = os.environ.get('OPENAI_BASE_URL')
        if not key or not address:
            raise RuntimeError('AGH_BENCH_API_KEY and OPENAI_BASE_URL have to be set where Harbor runs')
        limit = self._time_limit()
        await self._write(environment, 'instruction.txt', instruction)
        await self.exec_as_agent(
            environment,
            f'bash {ROOT}/bench/arena/attempt.sh',
            env={
                'STATE': STATE,
                'BENCH': f'{ROOT}/bench',
                'LOGS': self.environment_logs_dir.as_posix(),
                'MODEL': self._model,
                **self._settings,
                'TIME_LIMIT_S': str(limit),
                'OPENAI_BASE_URL': address,
                'AGH_BENCH_API_KEY': key,
            },
        )

    def populate_context_post_run(self, context) -> None:
        stream = self.logs_dir / 'agh-stream.jsonl'
        if not stream.is_file():
            return
        totals = dict.fromkeys(('input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'), 0)
        model_calls = tool_calls = 0
        with stream.open(errors='replace') as lines:
            for line in lines:
                if '"cost/ledger"' not in line and '"tool/call"' not in line:
                    continue
                try:
                    event = json.loads(line)['event']
                except (ValueError, KeyError, TypeError):
                    continue
                if event['type'] == 'tool/call':
                    tool_calls += 1
                elif event['type'] == 'cost/ledger':
                    model_calls += 1
                    for key, value in (event['data'].get('tokens') or {}).items():
                        if key in totals:
                            totals[key] += int(value or 0)
        try:
            outcome = json.loads((self.logs_dir / 'exit.json').read_text())
        except (OSError, ValueError):
            outcome = None
        context.n_input_tokens = totals['input'] + totals['cacheRead'] + totals['cacheWrite']
        context.n_cache_tokens = totals['cacheRead']
        context.n_output_tokens = totals['output']
        context.metadata = {
            **(context.metadata or {}),
            'model_calls': model_calls,
            'tool_calls': tool_calls,
            'tokens': totals,
            'outcome': outcome,
        }
