# E2B 2.64.0 source migration

Core Risk Fork and the hosted bundle continue to support Node >=20. The optional
E2B adapter now requires Node >=22.19.0 and exact `e2b@2.64.0`, matching upstream's
runtime requirement. Node 20 and Node 22.0–22.18 cannot load the SDK, construct its
process boundary, or enter build/live harnesses. Runtime checks precede option
reads and SDK imports, including inside the separately spawned SDK process.
Offline injected simulators remain available on Node 20 and cannot carry trusted
qualification or grant provider authority.

The SDK's upstream glob 14 migration addressed the earlier glob/minimatch path
tracked by GHSA-3g3m-2fjr-6pw4 and GHSA-g3hv-75wg-m249; that historical result
does not cover later advisories. The December 4 checkout-only repair resolves
minimatch 11.0.10 for GHSA-3924-r96c-gp9w within glob's existing range, without
changing E2B or weakening either full audit. See
[the qualification graph notes](./sdk-qualification/README.md).
Development qualification
has its own private, engine-strict package and lockfile in `sdk-qualification/`.
The original migration used no E2B dependency overrides; the later checkout-only
tar repair below adds one exact override, with no audit exception. The core install does
not install the optional peer automatically. Hosts choosing E2B must install the
exact SDK on a supported runtime, audit their actual full dependency graph, and
establish their own signed exact-byte closure binding.

The provider-free HTTP-refusal tests explicitly pin `undici@7.30.1` as a
development-only dependency rather than relying on the removed E2B transitive
dependency. Running this development test graph requires Node >=20.18.1; the
core production runtime remains Node >=20 and does not install Undici.

## Evidence and historical cleanup

Current evidence uses `agoragentic.risk-fork.e2b-qualification-evidence.v3`, bound
to SDK 2.64.0. The unchanged v1 JSON schema remains in the core package for
historical inspection. The current verifier rejects v1 evidence even if its SDK
field is rewritten; existing signatures and hashes cannot be migrated by editing
fields. Observer and trust envelopes retain their versions because they already
bind the entire evidence hash, including its profile and SDK closure. Their
signatures must be established again for new evidence.

The new adapter also refuses v1 historical cleanup bindings. An operator with an
existing old-profile journal must retain its exact original reviewed runtime,
signed artifacts and independent cleanup policy, or use separately authorized
provider-side reconciliation. Do not reinterpret an old journal as v2, silently
upgrade its SDK, or claim absence without observation. This source change neither
executes cleanup nor changes production credentials or installations.

## Qualification limits

Upstream SDK 2.51+ creates sandboxes through `/v2/sandboxes`; that endpoint always
uses secure envd access and no longer sends the deprecated `secure` option. The
adapter still requires `secure: true`. The real-SDK loopback test verifies the
exact v2 route, returned envd token on subsequent file access, exclusion of the
provider API key from that request, and the existing deny-all network, empty
authority and lifecycle bindings. This is wire-contract evidence, not a live
provider containment test.

The historical hackathon fake SDK and August canary records remain labelled
2.39.0. They are not renamed or used as evidence for 2.64.0. The prior 2.63.0
qualification records and exact byte bindings remain historical evidence and are
not relabeled or rewritten. Current metadata,
schema, exact-binding tests and SDK tests are separate. Core tests run on Node
20/22/24; SDK tests run on Linux at the minimum Node 22.19.0 and current Node
22/24, plus Windows/macOS on Node 22 to retain the previous platform coverage.
All qualification is provider-free. The hard-false live activation gate,
detached pinned signatures, dependency closure, read-only custody, cancellation,
cleanup and cost gates remain mandatory. No production qualification, package
publication, deployment or live-provider authorization is established here.

Upstream references: [SDK 2.64.0 metadata](https://registry.npmjs.org/e2b/2.64.0),
[SDK changelog](https://github.com/e2b-dev/E2B/blob/main/packages/js-sdk/CHANGELOG.md),
[glob migration](https://github.com/e2b-dev/E2B/pull/2069).

## December 2 qualification-only tar repair

New upstream tar advisories caused the optional SDK audit to fail. Keep E2B
2.64.0 exact and override only its qualification-root `tar` resolution from
7.5.23 to 8.0.5. The latter requires Node >=22, within this graph's >=22.19
floor. Its dependency removal reduces the locked graph from 24 to 20 packages;
no other retained package version changes. The core's Node 20 graph and shared
runtime/source bindings remain unchanged. No audit finding is suppressed.

The real SDK template archive path is tested with synthetic external API effects
and network-disabled uploads, including successful gzip/plain archives and
failed-upload cleanup. Full SDK closure and loopback suites remain required.
This major override is confined to this private development package, not a
transitive installation policy for downstream hosts. It does not fix a host's
plain E2B install or independently qualify tar extraction of hostile archives.

The changed installed dependency tree has a different integrity hash. Future
qualification must independently review and sign its exact closure; historical
evidence and signatures are neither edited nor reusable. The live gate remains
hard-false, and no provider template, sandbox or production release follows.

References: [tar 8.0.5 release](https://github.com/isaacs/node-tar/releases/tag/v8.0.5),
[tar package metadata](https://registry.npmjs.org/tar/8.0.5),
[representative symlink advisory](https://github.com/advisories/GHSA-mhqm-9wj8-w7r4).

## January 1 qualification security refresh

Keep E2B 2.64.0 exact. The checkout-only qualification graph now resolves
`tar@8.2.3` (from 8.0.5), `glob@15.0.21` (from 14.0.6), and
`minimatch@11.0.33` (from 11.0.10) to address the current tar, glob, and
minimatch advisories. The glob major-version override is confined to this
private development package, alongside the existing tar override; the core
Node 20 graph and producer/runtime SDK pin remain unchanged. No audit finding
is suppressed or ignored. This supersedes the December 4 minimatch repair and
the December 2 tar pin as the current qualification graph; historical evidence
and signatures remain historical and must not be relabeled.

The real SDK template archive and loopback compatibility tests must be rerun
against the new closure, and `npm audit --audit-level=low` must report zero
findings. A changed installed dependency tree has a different integrity hash;
any future qualification must independently review and sign its exact closure.
No provider call, deployment, publication, or live qualification follows from
this source-only dependency refresh.
