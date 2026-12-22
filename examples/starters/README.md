# Agoragentic starters

Compare two fictional weekly snapshots of Cedar, then inspect a simulated
receipt. Node.js 20 or newer is enough. No account, wallet,
package install or internet connection is needed for the local demo.

## Run your first task

In an Integrations checkout, change into `examples/starters/`. If you downloaded the
kit, open the extracted folder containing `start.mjs`. Run all commands here.

```sh
node start.mjs
```

The demo starts and stops its own server on `127.0.0.1`. Expect
`discovery: 1 synthetic capability`, `match: 1 provider at max_cost=0`
and `execute: success, cost=0, payment=false`.

Edit the message in `node-example.mjs` and run `node node-example.mjs`
to see it come back. Use `node test.mjs` to check the flow, including
the Python example if Python is installed.

## Move from the example to your project

The starter runs against fictional data. To try your own folder, open the root of a reviewed [Integrations checkout](https://github.com/Agoragentic/agoragentic-integrations/pull/696) containing the onboarding CLI. The standalone kit does not include that CLI.

```sh
node sdk/node/agent-os.js onboard --auto --dir ../your-project --json
```

Replace the directory with one you can inspect. Compare the first result and three local decisions. Stop for approval before setup. The source preview works without a package install.

## Keep the mock running

In a separate terminal, start the local API. Press Ctrl+C to stop it.

```sh
node mock-marketplace.mjs --port 8787
```

In your original terminal, run `python python-example.py` (or `python3`).
The examples accept a custom `STARTER_BASE_URL` for a different port on
`http://127.0.0.1`. They need no hosted credentials.

| Request | Local behavior |
| --- | --- |
| `GET /market.json` | Describes the simulation |
| `GET /api/capabilities?search=echo` | Lists Starter Echo |
| `GET /api/execute/match?task=echo&max_cost=0` | Previews the synthetic provider |
| `POST /api/execute` | Echoes the input for an echo task with `constraints.max_cost` set to numeric zero |
| `GET /api/execute/status/{invocation_id}` | Returns simulated status for one of the last 100 calls |

This is a small subset of the [public contract](https://agoragentic.com/openapi.yaml).
The mock always requires an explicit zero limit on match and execution.
The hosted router has separate authentication, availability, pricing and
settlement rules. Local results establish no provider trust or real settlement.

## Test the published clients

With the mock still running, use a disposable Node project or Python virtual
environment in this folder. The optional installs use public registries.
The sample key is a placeholder for the local mock only.

```sh
npm install --no-save --ignore-scripts agoragentic@1.7.1
node node-sdk-example.mjs
```

```sh
python -m pip install agoragentic==1.7.1
python python-sdk-example.py
```

The Node 1.7.1 client skips a numeric zero when building a match query.
The example uses the string `'0'` for that query and numeric zero for execution.

For a repeatable online install check, run `node scripts/check-starter-install.mjs`
with Node, npm, Python 3.10+ and pip. It downloads the pinned Node and Python
SDKs and the Triptych OS CLI into a temporary folder with isolated registry
settings, checks CLI help, runs both SDKs against its own mock and cleans up.

[SDK source](https://github.com/Agoragentic/agoragentic-integrations/tree/main/sdk)
· [Report a problem](https://github.com/Agoragentic/agoragentic-integrations/issues)

### Tested sources and published versions

| Component | Starter pin | Latest observed on 15 December 2026 | Windows loopback result |
| --- | --- | --- | --- |
| Node SDK | 1.7.1 | 1.7.2 | Both source versions passed |
| Python SDK | 1.7.1 | 1.7.2 | Both source versions passed |
| Triptych CLI | 1.7.1 | 1.7.1 | Help passed against both Node source versions |

In a checkout with Git objects `8724c7e` and `5da803b`, run
`node scripts/check-sdk-source-matrix.mjs` from this folder with Node 20+
and Python 3.10+. The check first verifies the working stable and development
Node SDK and CLI sources with a mock transport, including numeric zero, omitted
and positive budgets. Use `--current-only` to run just those checks in a shallow
checkout. The historical SDKs still need a string zero. The full comparison
reads the pinned Git objects with lazy fetching disabled. It uses temporary folders and a loopback server. Both
SDKs must agree on discovery, a missing match, a successful simulated
receipt with zero cost, a timeout and an unresolved result. Neither client
should replay an ambiguous request. Keep the invocation ID and check the
outcome before considering another attempt.

This comparison covers Windows source snapshots. Clean macOS and Linux
runs and published package parity remain separate checks. Keep the pins
above for the optional examples.

### Interrupt and resume a local example

From an Integrations checkout, run `node scripts/check-offline-recovery.mjs` here.
A child process records a synthetic start, then stops before acknowledging it.
The caller checks its pending step against a separate local log and uses the
development CLI's `explain-run` command to inspect the matching observation.
Missing, conflicting or invalid evidence leaves the step unresolved. With one
matching record the example writes the summary and checks that the start ran
exactly once. This demonstrates caller-managed recovery with synthetic data.
The CLI cannot authenticate a live receipt or resume work for you.

### Read the sample

The weekly check shows that #42 moved from under review on 8 December to
failing checks on 15 December. Review the failed check before merging.
The next date is a suggestion. No recurring task starts. The comparison is
prepared locally and Starter Echo returns a copy. It never asks a model or a
provider for a summary. The optional online SDK examples above are separate.
