# Risk Fork Hosted MCP Runtime Bundle

This directory builds the private, unpublished `@agoragentic/risk-fork-hosted-mcp@0.1.0-alpha.0` artifact. It bundles the reviewed `agoragentic-mcp` 2.0.0 enforcement/relay source and the fail-closed library surfaces of `@agoragentic/risk-fork@0.1.0-alpha.2` into one integrity-bound ESM file. Upstream source inputs are pinned by a sorted exact-digest inventory in `integrity-manifest.json`; packaged operational assets are independently exact-hashed. Reviewed UTF-8 source bytes canonicalize CRLF pairs to LF while preserving lone CR bytes. Ordinary builds require no Git history or object database, reject mismatched source, and accept a changed digest only through the explicit `--refresh-reviewed-sources` review action.

The artifact supplies library code only. It bundles the reviewed default-off
child transport and E2B adapter source, but no bundled provider has a
live-enabled or qualified execution path, and it supplies no operational
provider. It does not supply a production host, credentials, trust decisions,
deployment authority, approval, or permission to route live traffic.
Publication is deliberately disabled.

The same artifact now includes the reviewed managed-service source contracts
(`@agoragentic/risk-fork-managed-service-source@0.1.0-alpha.0`): configuration,
authentication, provider registry, memory/PostgreSQL stores, control plane,
worker/reaper, and worker-delivery journal/store. They share one module instance
with the bundled core, preserving factory identity checks. The source and bundle
are review-visible in this repository; `private: true` means the package is
unpublished, not that its source is confidential.

The generated artifact also carries the managed creation/execution authority
checks described in [the worker contract](../risk-fork/managed-service/WORKER.md):
method/resource-bound host capabilities, per-effect export checks and correlated
SDK-child permissions. The synthetic network-none source lab is not a hosted
production registration, E2B qualification or deployment. No default consumer
pin, live-provider gate or package-publication permission changes with this build.

Managed status observation additionally requires its own exact fork-bound host
authority and the serialized child's observe-only permission handshake. Failed
lookups remain unknown without cleanup/list fallback or journal mutation. This
does not add a controller status call, endpoint or hosted service; the default
consumer and source-disabled provider remain unchanged.

## Private host contract

The embedding host creates the only accepted enforcement capability:

```js
import {
  connectRemoteClient,
  createMcpEnforcementBoundary,
  createRiskForkMcpHostAdapter,
} from '@agoragentic/risk-fork-hosted-mcp';

const riskForkMcpHostAdapter = createRiskForkMcpHostAdapter({
  host_boundary: riskForkHostBoundary,
  trusted_phase_plan_source: trustedPhasePlans,
});
const enforcementBoundary = createMcpEnforcementBoundary(riskForkMcpHostAdapter);

const session = await connectRemoteClient({
  remoteUrl: 'https://qualified.example/mcp',
  enforcementBoundary,
});
```

`createRiskForkMcpHostAdapter` accepts only a factory-created Risk Fork host
boundary and a factory-created trusted phase-plan source. In live-default mode,
each plan must carry an `mcp_http_phase` operation whose closed schema and bindings
match those emitted by `createRiskForkMcpChildOperation()`, plus an exact
one-endpoint allowlist. The child operation has no response embedded in it; the
provider must produce the tainted response inside the disposable fork before clean
typed import. Every fallback remains rejected before request construction or
callback invocation until a durable host effect fence with exact idempotency and
terminal reconciliation is qualified.

The lower-level `MCP_ENFORCEMENT_SCHEMAS` and clean-import helpers remain exported
for contract verification. A custom host adapter using them is responsible for
the same opaque-session, exact-binding, cleanup, and no-bypass invariants.

The bundle also exports the local/durable portable-handle registry factories
and `createMcpPortableHandlePreEffectBoundary`. Construct that boundary from
this same bundle when installing it as `portable_handle_boundary`: mixing
factory objects from a separate core module instance loses the identity brand
and fails closed. The PostgreSQL handle store and its separate migration are
supplied by the core package, not this artifact's operational asset list; pass
the host-owned store to the bundled durable registry factory. See the core
[stateless host runbook](../risk-fork/STATELESS_HOST_RUNBOOK.md). No listener,
OAuth credential broker, migration execution, or live activation is implied.

The bundled validator implements the following targeted MCP `2026-07-28` Tools
schema rules.
`x-mcp-header` may annotate only `string`, `integer`, or `boolean` parameters;
`number` declarations and non-safe-integer runtime values fail before an
outbound MCP request. Typed results use JSON Schema 2020-12 by default, retain
only explicit draft-07 compatibility, and reject unsupported declared
dialects. An MCP `structuredContent` member may use any JSON type, including an
array or primitive, when the exact bound result schema permits it, subject
to taint and size, depth, and node bounds. Local pointer, nested-resource, and
anchor references in that schema remain resolvable after embedding in the
host-owned envelope. These source and bundle validation rules are not a claim
of full hosted MCP conformance or live provider qualification.

The embedding host owns trusted planning, owner policy, and the outer kill switch.
The provider executor must own and enforce the actual child network allowlist,
redirect policy, isolation, cleanup, and evidence. There is no clean-host or direct
network fallback in this package, and credentials remain unqualified. The
transport-evidence wrapper is only a validation contract: live qualification also
requires socket-bound observations from a reviewed executor and clean-side
corroboration. This bundle includes neither.

### Host-pinned prompts and source-test tool evidence

The reviewed provider-import DLP rejects raw prompt `messages`; it is not
relaxed by this bundle. `prompts/get` compatibility is instead provided by the
existing host-pinned static-prompt policy: an embedding host supplies an exact
`entries`/`catalog_hash` policy to `createTrustedRiskForkMcpPhasePlanSource`
and the matching `static_prompt_catalog_hash` to
`createRiskForkMcpHostAdapter`. The provider imports only the pinned-prompt
commitment, and the adapter substitutes the host snapshot returned by the
policy only after clean import. Unlisted prompt names or arguments fail closed.
The bundle now also exports `createMcpTransportResult`,
`createMcpWireResultMetadataEvidence`, `RISK_FORK_MCP_TRANSPORT_EVIDENCE_SCHEMA`
and `RISK_FORK_MCP_WIRE_METADATA_EVIDENCE_SCHEMA` so an embedding host can use
the same reviewed transport construction and static-commitment conversion.

For an in-process source-test child summary, the bundle exports the closed
zero-authority contract `RISK_FORK_MCP_SOURCE_TEST_TOOL_EVIDENCE_SCHEMA`,
`createRiskForkMcpSourceTestToolEvidence()` and
`validateRiskForkMcpSourceTestToolEvidence()`. It binds `tool_name` and
`arguments_hash` only, requires `source_test_only: true`, and requires exact
zero counts for `external_network_calls`, `protected_material_accesses` (the
reviewed neutral name for any credential, key, token or authority-material
read) and `spend_usd`. Extra, malformed or credential-bearing values are
rejected. This is a source-test evidence contract, not a credential broker or
authority grant.

## E2B and PostgreSQL host surfaces

### Managed-runtime distribution prerequisite

Construct managed factories from this same bundle. `createManagedServiceConfig()`
is default-off; enabled `production` configuration is rejected. The registry and
worker still accept only `local_test`. Packaging these factories does **not**
connect a signed qualification receipt to a production provider registration.
No listener starts on import and no migrations run automatically. Disabled
historical registrations remain available for identity-bound cleanup/recovery;
registration disablement is not itself a provider effect fence.

The managed migrators and attestors read five exact SQL assets from
`dist/migrations/` and the exact control-plane catalog from
`dist/runtime/postgres-control-plane-catalog-v2.json`, relative to the bundled
module. These are internal package assets, not new package subpath exports.
The owning builder copies them from reviewed source and both verification modes
reject missing, changed or extra physical assets. Existing distributed-authority
assets under top-level `migrations/` retain their previous layout.

`npm test` exercises the actual built and npm-packed worker with synthetic
providers: journal-before-execution, one-use/input-bound broker dispatch,
verified cleanup, restart recovery of a lost acknowledgement, disabled
historical cleanup, tenant/owner/scope/expiry checks and exact cancellation
replay. Production-config and broker-input guard mutants must fail these
behavioral assertions. No test provider has external effects.

The separate `npm run test:managed-postgres` command requires a literal-loopback
`RISK_FORK_MANAGED_TEST_POSTGRES_URL` naming a `risk_fork_*test` disposable
database, `RISK_FORK_MANAGED_TEST_CONFIRM_DISPOSABLE=YES_DELETE_DATA`, and the CA
certificate in `RISK_FORK_TEST_POSTGRES_TLS_CA`. Missing prerequisites fail;
database tests do not silently skip. It migrates unique task-owned schemas,
checks actual TLS/catalogs, rejects a wrong CA and untrusted supplied TLS pools,
exercises the control-plane and delivery stores,
rejects catalog/ledger drift, then removes only those schemas. The managed CI
matrix also sets `RISK_FORK_MANAGED_REQUIRE_POSTGRES_TESTS=1`, which makes the
npm-packed consumer test run this same database check against the **installed**
artifact. This disposable local/CI smoke does not qualify separated production
roles, managed-database operations, E2B, deployment or live traffic protection.

The main export also includes the framework-neutral Risk Fork host-boundary/import constructors, cleanup verification request/evidence validators, reviewed E2B adapter, paths, qualification evidence/trust functions, exact SDK dependency-closure verifier, authority-free source verifier, PostgreSQL authority class and production predicate, and PostgreSQL migration/schema-verification functions. These are library contracts only: they do not provide a production host, provider authority, or live activation. `e2b` is the only unbundled package surface: it is an optional, exact `e2b@2.64.0` peer requiring Node >=22.19.0; core bundle imports remain Node 20+. Evidence profile v2 rejects historical v1 bindings, including cleanup; see [migration notes](../risk-fork/E2B_SDK_MIGRATION.md). Qualified and historical-cleanup adapter use must provide the full signed evidence/trust chain plus `sdkProcessOptions`; the adapter privately constructs the original branded host-owned SDK process verifier. The raw process factory is internal and is not exported by the core root, qualification subpath, or this bundle. The older in-process loader path is not accepted for qualified SDK effects or historical cleanup, and merely installing that peer does not qualify E2B or grant execution authority.

The E2B build context preserves its reviewed repository-relative layout and is importable from:

```js
import {
  createRiskForkE2BTemplate,
} from '@agoragentic/risk-fork-hosted-mcp/e2b-context/risk-fork/e2b-template/template.mjs';
```

The package also exposes the reviewed assets below through package subpaths:

- `migrations/001_distributed_authority.pg.sql`
- `ops/postgres/owner-bootstrap.sql.template`
- `ops/postgres/roles.sql.template`
- `schema/e2b-qualification-evidence.v2.json`
- `schema/e2b-qualification-evidence.v3.json`

These files are inputs for an owner-controlled staging procedure, not a migration authorization or managed-database readiness claim. The PostgreSQL production predicate is intentionally strict; managed TLS, role separation, backup/restore, failover, monitoring, and reconciliation drills still require independent environment evidence.

### E2B is not the outbound MCP transport

The E2B adapter cannot safely be substituted for the host-owned outbound MCP session. Its clean-template requests use deny-all network settings and boot probes, but no credentialed run proves first-instruction or IPv6 containment; it runs bounded workspace operations and does not implement an arbitrary remote MCP transport. Its live SDK/provider path is also hard-disabled in the reviewed source because the same-UID birth watcher is not a separately privileged attestation authority. Signed qualification evidence cannot enable that path. `connectRemoteClient` therefore still requires a separately qualified host enforcement boundary that owns the network session and clean import. This artifact alone does not close the hosted-MCP runtime qualification gate.

### SDK process and cleanup migration

The `sdkProcessOptions` profile requires canonical absolute paths and exact
SHA-256 pins for the runtime artifact, Node binary, and complete SDK package
directory, with bounded process deadlines and lifetime. The host must provide
Linux non-root/read-only custody for every resolved runtime and dependency file,
zero effective/permitted/ambient capabilities, no-new-privileges, and no root
supplementary group. The bundle checks those conditions before SDK import, but
does not create the host custody, network policy, provider cap, or production
qualification. `providerApiKey` is accepted only as an explicit host input for
a separately authorized provider run; no ambient key is retrieved.

Expired signed evidence is cleanup-only. New savepoints, allocation, execution,
and lease renewal remain denied. Historical cleanup also requires the exact
signed provenance and original branded process verifier; a copied verifier,
caller-created raw factory, or legacy in-process loader is rejected. Validate
the documented behavior with the core fixture at
`risk-fork/test/e2b-cleanup-integrity.test.mjs`, which constructs the adapter
and asserts that `createSavepoint()` remains denied after expiry. The bundle's
`closeSdkProcess()` result reports direct process termination only and never
claims provider cleanup or production qualification.

## Reproducible artifact checks

The build graph pins `@modelcontextprotocol/node@2.1.2`, which declares support
for the patched `@hono/node-server@2.1.8`, alongside `hono@4.13.18`. The MCP
client and server are aligned at 2.5.0 to satisfy the Node adapter's server peer
and share the same core version. The exact
package contract and frozen lock retain these development dependencies; they
do not add a listener, change the host contract, or permit package publication.

Run the build, test, source-lineage verification, and pack checks only from this repository's source checkout, where `src/`, `test/`, and `scripts/build.mjs` are present:

```text
npm run build
npm test
npm run verify:source
npm run pack:dry
```

From an installed or extracted packed artifact, run the packaged integrity verifier instead:

```text
npm run verify
# equivalent: node scripts/verify-integrity.mjs
```

### Offline standalone-source acquisition (opt-in, no cutover)

An already available, clean standalone checkout may supply the Risk Fork source
bytes to the **same builder**. This candidate requires an exact
`@agoragentic/risk-fork@0.1.0-alpha.2` checkout with matching reviewed inputs.
The default build uses Integrations. For the optional offline build, supply
the full commit ID of a matching local checkout. No clone, fetch, provider
call or package install is performed by this route:

```text
node scripts/build.mjs --standalone-checkout /absolute/path/to/risk-fork-checkout --standalone-commit <full-commit-sha>
npm run verify:source
```

The commit is an explicit input, not an automatically trusted release. The
checkout must be its real Git worktree root at that exact full lowercase SHA,
with no staged changes, dirty tracked bytes, links, submodules or untracked
files (including ignored files; use a fresh checkout without `node_modules`).
CRLF/LF equivalence follows the existing reviewed-text normalization contract.
Git environment overrides are stripped; acquisition reads and checks immutable
local Git blobs, never checkout filters or hooks. The complete selected Risk
Fork inventory must match the current reviewed manifest exactly: missing, extra
or different source bytes fail closed. `--refresh-reviewed-sources` cannot be
combined with this lane. Dirty state is checked again before generated outputs
are written; immutable blobs, not later worktree reads, supply the build.

This is a **mixed-source compatibility build**, not adoption of the standalone
package graph. All reviewed `risk-fork/` inputs except `risk-fork/package.json`
come from the explicit standalone commit. MCP, Transaction Assurance, the
compatibility package metadata and hosted build/dependency closure remain from
this integrations checkout. The reviewed hosted and compatibility core graphs
now use `pg@8.23.1`, matching standalone's version and locked PostgreSQL closure;
the standalone package metadata is still excluded from dependency resolution.
Dependency alignment regenerates the v2 artifact/manifest through the owning
builder. It does not switch the default source or adopt the standalone lockfile.
The ordinary no-argument build remains available, and an opt-in acquisition must
reproduce the current reviewed artifact/manifest exactly.

A successful opt-in build emits one JSON acquisition receipt on stdout, binding
the selected commit/tree, exact acquired and retained inventories, excluded
package metadata, hosted package/lock hashes and resulting artifact/manifest
hashes. It is local build evidence, **not a signed release attestation** or proof
of remote repository ownership. Retain it with the command's exit status; a
saved receipt does not authorize a later build. The existing independent
`verify:source` rebuild still uses the integrations compatibility source tree
and proves closure/output equivalence, not the standalone acquisition history.
The receipt is not added to the packed runtime. Publication, deployment,
consumer cutover and live protection remain disabled or separately gated.

`integrity-manifest.json` records the source-attestation normalization contract, sorted reviewed-source digest inventory, upstream versions, every bundled source input, build version, runtime exports, packaged assets, optional exact E2B peer, and final bundle digest. The bundle is licensed under Apache-2.0. Its top-level `LICENSE` and `NOTICE` are exact, integrity-bound copies of the canonicalized reviewed Risk Fork core files, so Risk Fork attribution survives both the build and npm packing. The separately bundled MIT-licensed `agoragentic-mcp` source retains its complete ACRE copyright and permission notice in the exact, integrity-bound `LICENSE-MCP-MIT.txt` artifact. `THIRD_PARTY_NOTICES.txt` remains separate and is generated from exact dependency source bytes under each dependency's original license: a standalone license file is preferred, discovered from the package's actual directory entries, and recorded with its exact on-disk casing. Ambiguous or non-file license entries fail closed. Only the reviewed `pg-types@2.2.0` and `pgpass@1.0.5` fallbacks may use their complete single README license sections. The source path, byte count, source hash, extraction method, extracted byte count, and extracted hash are recorded and verified; a missing, ambiguous, unsupported, or incomplete fallback fails the build. The packed artifact has no mandatory runtime package dependencies or cross-worktree imports. Publication remains blocked by `prepublishOnly`.
