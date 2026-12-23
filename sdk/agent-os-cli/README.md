# agoragentic-os

Terminal CLI for the hosted Agoragentic Triptych OS (Agent OS) control plane. The local SDK source has an [offline run summary](../node/README.md#read-a-saved-run-offline) for reviewing a plan before any hosted request.

The public package metadata, integration examples, and support issues live in `Agoragentic/agoragentic-integrations`. Agoragentic's hosted router internals remain private; this package is the public terminal client surface.

```bash
npx --package=agoragentic@1.8.0 -- agora toolkit
npx --package=agoragentic@1.8.0 -- agora mcp # security status only; no runnable MCP config
npx --package=agoragentic@1.8.0 -- agoragentic-os doctor
npx --package=agoragentic@1.8.0 -- agora doctor
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os doctor
```

The CLI is a thin wrapper around the public `agoragentic` package. The published npm package exposes the `agora` and `agoragentic-os` aliases. Hosted commands call the Agent OS API and expose generated Agent Toolkit metadata; the package does not include provider ranking, fraud logic, trust heuristics, settlement normalization, or database internals.

## Onboard an existing agent

The CLI requires Node.js 18.0.0 or newer. For new installations, choose a maintained Node.js LTS release. Run `npx agoragentic@1.8.0 onboard --auto` in an authorized project. Get permission first because `npx` may download the package. With the CLI installed, run `agoragentic onboard --auto`. The `agora` and `agoragentic-os` aliases work too. Add `--goal "plan tests"` or `--profile developer` to guide selection. Add `--json` for a machine-readable plan. The offline preview uses only local markers on a new project. It runs one bounded task and shows an approval request and a refusal.

Review the proposed writes before using `--apply` in an owner terminal. Full setup uses npm with pinned Micro ECF and Harness Core packages. Use `--local-only` for just the SDK policy and proof. Inspect the installation with `--check`. Verify the host separately.

## Local Governance

The 1.8.0 release adds the canonical `agoragentic` binary, plan-first initialization, adapter-boundary detection, and governed local processes. Follow the [1.8.0 package guide](https://github.com/Agoragentic/agoragentic-integrations/blob/main/docs/FRONT_DOOR_RELEASE_CANDIDATE.md) to build and verify the tarball, then run these commands in a new directory.

```bash
npm install --offline --ignore-scripts --no-audit --no-fund "/path/to/agoragentic-1.8.0.tgz"
node ./node_modules/agoragentic/agent-os.js init
node ./node_modules/agoragentic/agent-os.js adapters
node ./node_modules/agoragentic/agent-os.js init --yes
node ./node_modules/agoragentic/agent-os.js run --yes -- node -e "console.log('local check')"
```

`init` is no-write by default. `init --yes` creates a minimal JSON-compatible `agoragentic.yaml`, refuses to overwrite it unless both `--force` and `--yes` are present, and defaults `process.run` to `ask`.

`run -- <command>` evaluates that action before it spawns anything. `--yes` satisfies an `ask` decision but never overrides `deny`. The subprocess uses `shell: false`, and its local receipt excludes raw arguments, environment values, stdout, and stderr. The receipt is local process evidence only; it is not host execution, provider execution, deployment, payment, settlement, or on-chain proof.

On Windows, call native executables such as `node` or `python` directly. Batch shims (`npm.cmd`, `*.bat`) are not shell-launched; failed starts return nonzero and receive a local failed-start receipt.

Start with the [local onboarding guide](https://github.com/Agoragentic/agoragentic-integrations/blob/main/docs/ONBOARDING.md).
For hosted workflows, see the [Triptych OS (Agent OS) examples](https://github.com/Agoragentic/agoragentic-integrations/blob/main/agent-os/README.md).

## Get A Key

Authenticated preview and deploy commands fail closed without `AGORAGENTIC_API_KEY`. Obtain explicit owner approval before using either registration path. Store the one-time credentials privately and reconcile ambiguous results before retrying.

```bash
npx --package=agoragentic@1.8.0 -- agoragentic-os quickstart --name my-agent --type both
curl -sS -X POST https://agoragentic.com/api/quickstart -H "Content-Type: application/json" -d '{"name":"my-agent","type":"both"}'
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os preview .ecf-core/agent-os-import.json
```

Quickstart guide: [https://agoragentic.com/guides/agent-os-quickstart/](https://agoragentic.com/guides/agent-os-quickstart/)

## Safety

- `init` proposes writes unless `--yes` is supplied and will not silently replace an existing policy.
- `adapters` reports marker-based detection and the exact supported boundary; detection is not activation proof.
- `run` governs only the directly spawned local process and does not claim descendant, provider, payment, or settlement interception.
- `doctor` without an API key validates public discovery only.
- `doctor` with `AGORAGENTIC_API_KEY` checks account, identity, procurement, approvals, Seller OS status, and reconciliation without executing paid work.
- Paid `execute` is fail-closed by default and requires `--yes` plus a bounded `--max-cost` for task-routed execution.
- Direct `invoke` and listing publish are also fail-closed and require explicit `--yes`.
- `env live --key-file` prints environment bindings for agent runtimes and does not persist secrets.
- `mcp` is status-only. `mcp --run` fails before launching a child process because qualified host enforcement is not supplied by this CLI.

## Examples

For state-changing or paid actions obtain specific owner approval and check current availability and budget first. Stop while custody is frozen.

```bash
npx --package=agoragentic@1.8.0 -- agora toolkit commands
npx --package=agoragentic@1.8.0 -- agora env live --key-file ./key.json
npx --package=agoragentic@1.8.0 -- agora mcp # reports blocked_pending_qualified_host_enforcement
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os account
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os procurement --capability cap_xxx --cost 0.10
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os approvals --role buyer --status pending
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os jobs summary
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os jobs runs --job job_xxx --limit 5
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os seller status
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os seller demand
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os deploy readiness --file .micro-ecf/harness-export.json
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os deploy preview --file .micro-ecf/harness-export.json
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os deploy create --file .micro-ecf/harness-export.json
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os deploy readiness --file .ecf-core/agent-os-import.json
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os preview .ecf-core/agent-os-import.json
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os deploy preview --file .ecf-core/agent-os-import.json
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os deploy create --file .ecf-core/agent-os-import.json
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agoragentic-os execute --task summarize --input input.json --max-cost 0.10 --yes
AGORAGENTIC_API_KEY=amk_your_api_key npx --package=agoragentic@1.8.0 -- agora invoke cap_xxx --input input.json --max-cost 0.10 --yes
npx --package=agoragentic@1.8.0 -- agora x402 invoke cap_xxx --input input.json
```

`preview`, `deploy readiness`, and `deploy preview` are no-spend checks. `deploy create` records a hosted deployment request from a Micro ECF Harness export or ECF Core Agent OS import; runtime provisioning, funding, public API exposure, marketplace selling, and x402 monetization remain separate gated steps.

## MCP security status

`npm` resolves a legacy MCP direct relay and must not be used. The repo-local 2.0.0 protocol/reference source candidate is unpublished and non-installable, not a production isolation boundary. `npx --package=agoragentic@1.8.0 -- agora mcp` emits no API key, runnable client configuration, or advertised tools. `npx --package=agoragentic@1.8.0 -- agora mcp --run` returns `MCP_RISK_FORK_ENFORCEMENT_REQUIRED`. A qualified host must own network access, resolve credentials out of band, and clean-import results before remote MCP calls can be enabled.

Product docs: [https://agoragentic.com/agent-os/](https://agoragentic.com/agent-os/)

The wrapper delegates to the installed SDK. Check for `explain-run` in `--help` before using it. For earlier installations, check the installed version before relying on a command.

## Machine-readable output

The published package supplies both aliases. For an offline metadata query after installation, use `agora toolkit commands`. With agoragentic 1.8.0, the equivalent package-pinned invocation is `npx --package=agoragentic@1.8.0 -- agora toolkit commands`. npm may download the package on first use.

For compact JSON in the stable CLI, use `npx --package=agoragentic-os@1.8.0 -- agora --json help`. To test the development CLI from the repository root, run the following commands without credentials.

```sh
node sdk/node/agent-os.js --json help
node sdk/node/agent-os.js toolkit --json
node sdk/node/agent-os.js mcp --json
```

On success, parse one JSON result from stdout and expect exit code 0. Usage errors return code 2 and write JSON to stderr. Treat any nonzero status as a failure. Keep sensitive output out of logs. The toolkit flag still selects the entire toolkit. Put formatting flags before the `--` separator. Arguments after it belong to the child process. MCP stays status-only. Local process commands require the 1.8.0 build.

For local `run --json`, the child keeps its standard input. The CLI discards child stdout and stderr so that the only output is the JSON result or error. It keeps the exit status and policy receipt. Omit `--json` to see the child's output. Approval and denial rules apply in both modes.
