# Onboard an existing agent

Open a project you have permission to inspect. The CLI requires Node.js 18.0.0 or newer. For new installations, choose a maintained Node.js LTS release. Full setup requires npm.

```sh
npx agoragentic onboard --auto
```

The package runner may download software. To use the published 1.8.0 release explicitly, run `npx agoragentic@1.8.0 onboard --auto`. If the CLI is already installed, use `agoragentic onboard --auto`. The aliases `agora` and `agoragentic-os` work too.

To run the preview from this source checkout without downloading a package, replace `../my-project` with the authorized directory.

```sh
node sdk/node/agent-os.js onboard --auto --dir ../my-project
```

The first run chooses a profile, runs one local task and returns three receipts. Expect an allowed task, an approval request that stops and a blocked publication. The preview needs no account, model key, GitHub token or wallet. The CLI uses temporary storage for the decisions and removes it before exiting. A new preview leaves project files unchanged and makes no network requests by default.

## Give this to a coding assistant

> Use the reviewed Agoragentic source to preview onboarding only in the project I authorize. Show me the suggested profile, the local result, any existing configuration and the three decisions. Explain what the host must still enforce. Stop before installing anything, editing my project, contacting a service or granting permissions.

Use `--json` for the machine-readable response. Require exit code zero, `ok` and `result.schema` equal to `agoragentic.onboarding.v1`. Inspect `mode`, `request.conflicts` in a preview, `handoff`, `readiness`, `proof` and `discovery`. A configured hook or marker never proves host activation. On failure, read the JSON error on stderr and stop. Never automate the confirmation.

## Select a profile

On a new project, Git and a workflows folder suggest repository maintenance. A Node, Python or Rust manifest suggests development. Other projects start in Explorer. The CLI checks marker names without reading project contents or running project scripts. An installed project also has its onboarding evidence checked. A short `--goal "run tests"` selects a template by keyword. Keep private details out of shell arguments. An explicit `--profile` takes priority.

| Profile | First local result | Additional actions that require review |
| --- | --- | --- |
| `explorer` | Marker inventory | Any proposed scope change |
| `developer` | Languages and test folders | Edits, tests and processes |
| `repository-maintainer` | Draft review summary | Edits and tests |
| `researcher` | Outline citing marker names | Source inspection |
| `autonomous-operator` | One cycle with an explicit stop | Starting the cycle |
| `marketplace-buyer` | Unsent zero-cost match plan | Requesting a quote |
| `agent-creator` | Child proposal with empty inherited authority | Reviewing the child |

Every [profile](../sdk/node/schema/onboarding-profiles.json) permits the inventory and its bounded first task. Unknown actions default to denial. A request to change scope stops for review. Scope expansion, credentials, spend, marketplace execution, scheduling, child launch, pushes, opening PRs, deployment and publishing remain denied. These limits apply where the policy is evaluated. Use your own model or loop and bind each real tool to its actual action in the calling host. A process-level decision covers just that process launch.

## Review and apply

The examples below use the source checkout. For the published CLI, replace `node sdk/node/agent-os.js` with `npx agoragentic@1.8.0` and set `--dir` to the same authorized directory. Use the same profile, target and optional setup flags for preview and installation. Review the request before the owner runs the second command in a terminal.

```sh
node sdk/node/agent-os.js onboard --auto --dir ../my-project --profile developer --json
node sdk/node/agent-os.js onboard --apply --dir ../my-project --profile developer
node sdk/node/agent-os.js onboard --check --dir ../my-project --json
```

Confirm only if the absolute directory, packages, host and files match your intent. A terminal prompt is a confirmation step. Your host must authenticate the owner and restrict terminal access. Piped input and unattended approval flags are rejected.

- Default setup uses npm bundled with Node, an isolated directory, disabled install scripts and the [pinned package lock](../sdk/node/schema/onboarding-tools.json). It may download Micro ECF 0.1.6, Harness Core 0.4.3 and their dependencies. It generates a marker-only context from `WORKSPACE.md`, checks the single source and imports the snapshot into Harness. The temporary tools are removed unless a host connection was requested.
- Add `--offline` for cached packages only. The locked offline `npm ci` step allows up to 10 minutes for disk activity. Online installs and each helper process retain their 90-second limits. If npm times out, wait for disk activity to settle before retrying. Add `--local-only` to skip npm, Micro ECF and Harness entirely. Both modes write `agoragentic.yaml` and records under `.agoragentic/onboarding/` after confirmation.
- Add `--connect claude-code` to the full setup only for an approved project. This creates `AGORAGENTIC.md`, a project `.claude/settings.local.json` PreToolUse hook and a retained runtime under `~/.agoragentic-hosts/`. It refuses existing local settings. It can restrict the whole project session. Only a matching marker report can be auto-allowed. Other eligible reads and selected edits require review. Shell calls, network tools and delegation are denied. A stricter Harness decision wins. Verify a benign read and blocked action inside your actual host before relying on it. Review the runtime's `decisions.jsonl` for local decisions. They do not prove execution.
- Add `--discover` only with permission to contact the [public MCP catalog](https://agoragentic.com/.well-known/mcp/server.json). This optional GET sends no project or goal data and returns only anonymous tool names. Unavailability leaves local proof intact. For separate host setup, review the [agent guide](https://agoragentic.com/agent-setup.md). Registration, account linking, external calls and settlement each need separate authorization.

### Installing through a proxy

The 1.8.1 source adds proxy support to the pinned npm install. The published 1.8.0 installer uses a clean npm environment without proxy settings. Use a prefilled cache with `--offline` on 1.8.0 if the registry requires a proxy.

For 1.8.1, set `HTTPS_PROXY` in the launching terminal to an approved HTTP or HTTPS origin such as `http://proxy.example:8080`. Use `HTTP_PROXY` as a fallback. Lowercase equivalents work too. Keep both spellings consistent if you set both. npm receives the selected origin and any `NO_PROXY` host list. A matching exclusion can send registry traffic directly. Check exclusions with your network administrator.

Keep credentials, paths and query parameters out of the proxy URL. Setup rejects unsafe settings before starting npm. It ignores project and user npm configuration, tokens and custom TLS overrides. For authenticated proxies use an approved prefilled cache and `--offline`. Keep certificate verification enabled. Neither offline installation nor the local hook probes receive proxy settings. The initial `npx` package download is a separate step.

### Reading the MCP catalog

`onboard --discover` lists anonymous names from the public catalog at the time of the request. `agora toolkit mcp` describes configured tools. A custody freeze can withhold configured tools and pause paid execution. Neither list grants execution permission. `agora mcp` reports the local transport status and cannot start a direct session.

## Inspect or remove the installation

Inspect `.agoragentic/onboarding/proof.json` for the original three receipts. A repeat check produces fresh ephemeral examples. It compares the local policy, generated files, marker summary and any retained runtime with the recorded installation. Local snapshots can detect drift. They are unsigned and do not attest host enforcement. Repeating the same setup verifies existing files without replacing them. Existing unrelated policies and changed installations require manual review.

Keep local outputs private. Before changing profiles, pause the host and compare files to `.agoragentic/onboarding/install.json`. Back up owner edits. Remove only the unchanged generated settings, report and files listed in the record. For a connected installation, also review and remove only its matching `onboard-*` directory under the owner's private tools folder. Remove the reviewed install record last. Preserve unrelated settings, receipts and project directories. Preview again in a clean folder if uncertain.

## Reproduce the tests

Run `node --test test/local-governance-cli.test.mjs` for the seven profiles and refusal cases. Run `node sdk/stable/check.mjs` to test installed packages. On POSIX with the pinned packages in the npm cache, `python3 scripts/verify-onboarding.py` exercises confirmation in disposable terminals, both setup scopes, the installed hook, repeat runs and drift detection without starting a live agent.
