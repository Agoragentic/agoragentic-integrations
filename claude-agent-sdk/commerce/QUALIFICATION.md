# Commerce integration qualification

Verified locally on September 8, 2026 with Python 3.14.2 and Node 24.13.0.
This is a source integration with reproducible dependency-backed checks, not a
live merchant connector or a qualified complete Commerce runtime. The catalog remains experimental.

| September 8 boundary | Evidence | Scope |
| --- | --- | --- |
| Preflight and synthetic SQLite store | 31 Python and 14 JavaScript regression tests | Approval expiry/revocation/binding, retries, persistence, atomic local evidence, receipt projection |
| Anthropic shared executor | `upstream_conformance.py`, eight cases | Real pinned executor, provenance, two approval gates, visible approved edit, expiry/revocation/changed request, apply-time guardrails |
| Python SDK 0.2.139 | `sdk_conformance.py` | Real HookMatcher/options, registration conversion, callback dispatch and serialized denial; synthetic CLI transport peer |
| TypeScript SDK 0.3.263 | `sdk-contract.ts`, `sdk-wire.test.mjs` | Strict SDK type compatibility and public query control-wire dispatch; synthetic in-memory CLI peer |
| Real CLI 2.1.263 + TypeScript SDK 0.3.263 | `cli-enforcement.test.mjs`, two cases | Real native CLI and Write tool; loopback Messages fixture; control = one file effect/one PostToolUse, adapter deny = zero effects/zero PostToolUse |
| Harness Core 0.4.2 (historical) | `dependencies.test.mjs` | Real canonical APIs, exported proof/receipt schemas, zero spend and explicit local evidence scope |
| Clean consumer installation | `framework-adapter-contracts.test.mjs` | Catalog copy instruction installs the Python adapter into an empty project and the imported adapter fails paid execution closed |
| Optimized Python qualification | `qualification-safety.test.mjs` | Qualification, fixture-evidence, and adapter-entrypoint checks contain no removable assertions; paid gating and deliberate failures remain stable under normal Python and `python -O` |

The upstream commit remains `fd4d59224ab96b43c6dc6888207c67b3bd5a24cf`, recorded
once for machine consumption in `upstream.json`. The driver verifies a clean
checkout, five reviewed boundary-file Git blobs, and actual Python import origins.
Python dependencies follow the upstream requirements pins (including anthropic
0.122.0 and pydantic 2.13.4). Windows-only transitive packages and build tooling
are resolved during setup; this is not a fully hash-locked Python supply chain.
The npm dependency closure is committed in `../package-lock.json`.

The current development closure pins `@modelcontextprotocol/sdk` to `1.32.0`.
The earlier `1.31.0` override addressed
[GHSA-6qxp-vccf-f47h](https://github.com/advisories/GHSA-6qxp-vccf-f47h).
This does not change the Claude SDK or CLI pin, enable OAuth/MCP, or qualify a
live host. Use the exact-head type, wire, CLI, and dependency-audit results when
evaluating this newer closure; the historical September 8 results above are not
evidence for a changed lockfile.

The older TypeScript SDK 0.2.141 had unresolved names in its published declarations.
The tested 0.3.263 pin passes strict checking without `skipLibCheck`, local declaration
patches, or copied SDK types. Its installed npm closure reports zero vulnerabilities
at verification time. Python and TypeScript package versions are independently scoped.

## Reproduce

### December 2 WebSocket dependency repair

The December 2 repair overrode only `agoragentic-harness-core@0.4.2`'s
`ws` resolution to exact `8.23.0` for
[GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr).
The installed-dependency test resolves from Harness itself, so a patched root
package cannot hide an older nested copy. The existing canonical proof/receipt
composition, strict type, SDK wire and actual CLI fixture checks remain required.
The WebSocket repair used no audit exception or Harness downgrade. It retained
Claude SDK `0.3.330`, bundled CLI `2.1.330`, Harness `0.4.2` and AHP `0.8.0`.

The override covered only the development graph in this checkout. It did
not change published Harness `0.4.2` or downstream installations. See the
upstream [8.23.0 release](https://github.com/websockets/ws/releases/tag/8.23.0).

### Current development dependencies with Harness Core 0.4.3

The Claude fixture uses the [Harness Core 0.4.3 release](https://github.com/Agoragentic/agoragentic-harness-core/releases/tag/v0.4.3).
Its [publish run](https://github.com/Agoragentic/agoragentic-harness-core/actions/runs/49908684837)
and [npm provenance](https://registry.npmjs.org/-/npm/v1/attestations/agoragentic-harness-core@0.4.3)
identify commit `19b4d707996bc25cc67084c43a27687ac2c423a4`. The package
integrity in the lockfile matches the published archive. The separate
[August catalog record](../../harness-core/CURRENT_RELEASE_EVIDENCE.json)
covers 0.4.2 and provides no qualification for this fixture.

Harness Core 0.4.3 declares `ws` at `8.23.0` directly. The consumer overrides
that resolution to exact `8.23.4` for Harness Core 0.4.3 to address the current
`ws` advisories. The installed-dependency test checks the declared Harness
version, the consumer override and the installed Harness version, then verifies
that both resolve the same module path and the patched installed version.
The fixture still validates the exported proof and receipt schemas.

Strict type checking uses TypeScript 7.1.2 with Claude Agent SDK 0.3.353. The CLI
fixture checks the installed SDK version against the package pin, requires its
manifest to declare CLI 2.1.353, and verifies the selected native executable
against that manifest before starting the child process. The existing loopback
fixture still requires one inert write in the control and zero writes with the
adapter's deny hook. Use the exact-head CLI, wire, type and audit results for
this closure. The earlier WebSocket and September qualification records cover
their original dependency versions.

### Commands

From a complete checkout of this integration repository, choose two separate
development directories outside the repository. The first command explicitly
downloads source/dependencies and creates the virtual environment; it then runs
the upstream and Python SDK checks. It never starts Claude or uses an API key.

```bash
python claude-agent-sdk/commerce/qualify.py --checkout /path/to/commerce-upstream --venv /path/to/commerce-venv
npm --prefix claude-agent-sdk ci --ignore-scripts
npm --prefix claude-agent-sdk run typecheck
npm --prefix claude-agent-sdk test
npm --prefix claude-agent-sdk run test:cli
python claude-agent-sdk/adapter.test.py
node --test test/framework-adapter-contracts.test.mjs
```

The existing `adapter-conformance` CI job runs these dependency-backed checks
without silent skips. Read hosted CI on the exact PR head separately from this
local record. Network access is required for dependency installation; the fixture
and SDK wire tests use no remote provider or model. The synthetic CLI peers are
explicit test doubles, not evidence that a real CLI obeyed a deny.

## Real CLI enforcement scope

The separate CLI lane uses the documented [gateway configuration](https://code.claude.com/docs/en/llm-gateway)
seam (`ANTHROPIC_BASE_URL`) with a deterministic local Messages fixture. The CLI
and SDK are unmodified. The test verifies the platform binary checksum against
the installed SDK manifest before spawning it. Fresh temporary home/config/cwd,
an allowlisted process environment, a non-provider fixture key, restricted tools,
no user/project settings, and no MCP configuration keep the run local. The fixture
does not forward requests; proxy CONNECT and unexpected routes fail the test.
This is not OS-level network or filesystem containment.

The same predetermined `Write` request is sent in both runs. The control host
permits only the exact synthetic path/content. The adapter-installed run records
`Unsupported_Tool` from its actual registered callback, an error tool result,
zero successful PostToolUse events, and no file. The control records one successful
PostToolUse and the exact file content. A missing hook, missing CLI round trip, or
missing positive effect fails rather than being interpreted as a successful deny.

This closes the bounded real-CLI unsupported-tool-denial gate for the TypeScript
adapter. It does not qualify Python's bundled CLI, a real model/provider, commerce
tool approval through MCP, an authenticated UI, or a live merchant. The shared
executor/SQLite proof remains separate from the CLI Write proof. Upstream
`qualified_runtimes` stays empty because no complete Commerce Agents runtime has
been qualified. Independent review and owner acceptance remain required.
Local Harness receipts remain self-reported fixture evidence, not settlement proof.

No custody activation, payment enablement, deployment, registry publication,
listing publication, live merchant connection, or private ECF export is included.
