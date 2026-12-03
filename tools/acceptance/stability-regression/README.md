# Stability regression

Run the simulated suite from the repository root with `node tools/acceptance/stability-regression/run.mjs`. It runs ten loopback faults with retries enabled and disabled for each of three fixed seeds. Each case checks the terminal event, then appends a tool exchange and compares the request history with the original wire bytes. It uses an empty temporary home.

The Stability regression workflow runs this suite and the heavy tier daily. Its optional real-provider job runs a built CLI turn and resumes the same session after restarting the daemon. Configure the GitHub environments `stability-deepseek`, `stability-doubao` and `stability-jev` with their respective secrets.

| Environment secret | Value |
| --- | --- |
| `STABILITY_PROVIDER_CONFIG` | A valid profile configuration JSON document with a `profile` name and `provider.credentialRef` for the selected route |
| `STABILITY_API_KEY` | The matching provider credential |

Select the `real` input on manual dispatch to exercise these environments, or set the repository variable `STABILITY_WEEKLY_REAL=true` to enable the Sunday run. Real jobs use provider quota. The runner creates a temporary credential store for each job and removes it on exit. Workflow job names distinguish `[SIMULATED]` and `[REAL]` results.
