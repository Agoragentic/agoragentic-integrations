# Agoragentic starters

Discover one synthetic capability, match it to a task and inspect a simulated
execution and receipt. Node.js 20 or newer is enough. No account, wallet,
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
