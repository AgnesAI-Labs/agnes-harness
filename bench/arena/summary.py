"""Prints the results of a Harbor job: python3 summary.py <job folder>."""

import json
import re
import sys
from pathlib import Path

job = Path(sys.argv[1])
trials = sorted(job.glob('*/result.json'))
if not trials:
    sys.exit(f'no attempt has a result under {job}')


def shows_result(folder: Path) -> bool:
    """Whether the grader shows a test result. Many fetch their tools first, and score 0 when that fails."""
    output = folder / 'verifier' / 'test-stdout.txt'
    text = output.read_text(errors='replace') if output.is_file() else ''
    return (folder / 'verifier' / 'ctrf.json').is_file() or bool(re.search(r'\d+ (passed|failed|error)', text))


tasks: dict[str, list[int]] = {}
tokens = dict.fromkeys(('input', 'cached', 'output', 'reasoning'), 0)
notes = []
builds, prompts = set(), set()
for path in trials:
    trial = json.loads(path.read_text())
    task = trial.get('task_name') or path.parent.name.split('__')[0]
    agent = trial.get('agent_result') or {}
    extra = agent.get('metadata') or {}
    outcome = extra.get('outcome') or {}
    tokens['input'] += int(agent.get('n_input_tokens') or 0)
    tokens['cached'] += int(agent.get('n_cache_tokens') or 0)
    tokens['output'] += int(agent.get('n_output_tokens') or 0)
    tokens['reasoning'] += int((extra.get('tokens') or {}).get('reasoning') or 0)
    rewards = (trial.get('verifier_result') or {}).get('rewards') or {}
    row = tasks.setdefault(task, [0, 0, 0])
    if 'reward' in rewards:
        row[0] += float(rewards['reward']) > 0
        row[1] += 1
    else:
        row[2] += 1
    # What a person has to look at before the job counts for anything.
    fault = (trial.get('exception_info') or {}).get('exception_type')
    problems = [f'error {fault}'] if fault else []
    if 'reward' in rewards and not float(rewards['reward']) and not shows_result(path.parent):
        problems.append('no test result from the grader, its 0 may say nothing: read verifier/test-stdout.txt')
    if not outcome:
        problems.append('no exit record')
    else:
        if outcome.get('reason') not in ('completed', 'cancelled') and outcome.get('exitCode') != 124:
            problems.append(f'ended as {outcome.get("reason")}')
        if outcome.get('fault'):
            code = (outcome.get('error') or {}).get('code') or 'no answer'
            problems.append(f'the {outcome["fault"]} failed ({code})')
        elif outcome.get('unansweredSeconds', 0) >= 300:
            problems.append(f'waited {outcome["unansweredSeconds"]} s for the model at the end')
        if outcome.get('keyRemoved'):
            problems.append('the model read the key, which was taken out: replace it')
        if 'keyRemoved' in outcome and outcome['keyRemoved'] is None:
            problems.append('not searched for the key: do not publish')
        if not outcome.get('interceptorLoaded'):
            problems.append('interceptor not proven')
        if outcome.get('refusedCalls'):
            problems.append(f'{outcome["refusedCalls"]} calls refused')
        builds.add(outcome.get('commit'))
    if extra.get('keyLeftIn'):
        problems.append(f'THE KEY IS IN {", ".join(extra["keyLeftIn"])}: do not publish')
    prompt = path.parent / 'agent' / 'system-prompt.txt'
    if prompt.is_file():
        prompts.add(prompt.read_bytes())
    else:
        problems.append('system prompt not proven')
    if problems:
        notes.append(f'  {path.parent.name}: {", ".join(problems)}')

passed, graded, ungraded = (sum(row[i] for row in tasks.values()) for i in range(3))
print(f'{job}: {passed} of {graded} graded attempts passed, {ungraded} without a grade')
for task, (good, all_graded, missing) in sorted(tasks.items()):
    print(f'  {task:<44} {good}/{all_graded}{f" ({missing} without a grade)" if missing else ""}')
print('tokens: ' + ', '.join(f'{name} {count:,}' for name, count in tokens.items()))
if tokens['output'] and not tokens['reasoning']:
    print('no reasoning tokens were reported: check that the endpoint has thinking on')
for name, found in (('builds', builds), ('system prompts', prompts)):
    if len(found) > 1:
        print(f'{len(found)} {name} in one job: its attempts do not belong together')
if notes:
    print('to look at:')
    print('\n'.join(notes))
