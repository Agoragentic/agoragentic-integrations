# Optional E2B SDK qualification

This private development package installs exact E2B 2.64.0 on Node >=22.19.0.
It is excluded from the core npm tarball. Core remains Node >=20 and does not
install E2B. Run from a source checkout:

```sh
npm --prefix risk-fork ci --ignore-scripts --no-audit --no-fund
npm --prefix risk-fork/sdk-qualification ci --engine-strict --ignore-scripts --no-audit --no-fund
npm --prefix risk-fork/sdk-qualification audit
npm --prefix risk-fork/sdk-qualification test
```

Tests retain SDK closure/provenance and process-boundary refusals, exact v2 API
serialization, and envd access-token binding through loopback only. Synthetic
build/live gate tests make no provider calls. They do not establish live E2B
qualification or permission to use a provider. See [migration notes](../E2B_SDK_MIGRATION.md).

The checkout-only qualification graph overrides E2B 2.64.0's `tar` dependency to
exact `8.0.5` to address the upstream tar 7.x advisories. This is a deliberate
major-version override, not an audit exception. Both packages fit this graph's
Node >=22.19 floor. The core package's optional peer and production closure do
not inherit this development-root override. Hosts must independently audit and
qualify their own installed closure; an unmodified E2B install is not repaired
by running these tests.

The compatibility test executes the real SDK template COPY/hash/archive/upload
path with a synthetic API client and network-disabled upload dispatcher. It
checks gzip/plain archives, nested payloads, ignore rules, exact Content-Length,
failed upload refusal and temporary-file cleanup. It creates no provider
template or sandbox. Existing closure tests reject changed dependency bytes;
old signed closure hashes cannot be reused for this changed install.
