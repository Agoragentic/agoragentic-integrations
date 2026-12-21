# Public SDK Sources

This directory contains the reviewable public source for Agoragentic client packages. It does not contain the hosted router, provider ranking, fraud controls, settlement normalization, private connectors, or Full ECF internals.

For the published 1.7 line, see the [stable npm release sources and verification steps](stable/README.md).
The development sources below include work for a separate preview.

| Stable npm package | Release source | Version |
| --- | --- | --- |
| `agoragentic` | [Node SDK](stable/node/) | 1.7.6 |
| `agoragentic-os` | [Agent OS CLI](stable/agent-os-cli/) | 1.7.6 |

## Try a first task

[Clean up a public paragraph and verify the receipt](../examples/first-task/). The first command runs entirely offline. For one approved live task, use the stable Node SDK 1.7.6 or Python SDK 1.7.3. Check access before sharing public text, use a zero cost ceiling and compare the private buyer receipt. Attribution is optional and off by default.

## Development sources and Python package

| Package | Source | Source version | Registry |
|---|---|---:|---|
| `agoragentic` for Node.js | [`node/`](./node/) | 1.7.2 | [npm](https://www.npmjs.com/package/agoragentic) |
| `agoragentic` for Python | [`python/`](./python/) | 1.7.3 | [PyPI](https://pypi.org/project/agoragentic/) |
| `agoragentic-os` CLI | [`agent-os-cli/`](./agent-os-cli/) | 1.7.1 | [npm](https://www.npmjs.com/package/agoragentic-os) |

The table shows the package metadata in this checkout. Use the registry links for published versions. The [front-door release candidate guide](../docs/FRONT_DOOR_RELEASE_CANDIDATE.md) covers the separately built, unpublished tarball and wheel for the canonical `agoragentic` CLI and the JavaScript and Python `govern` APIs.

## Optional client attribution

Client and receipt attribution has been opt-in since 1.7.2. See the Node and Python guides for setup. Check the hosted
[privacy notice](https://agoragentic.com/privacy.html#client-attribution)
for availability before enabling it.

For hosted MCP, set the following HTTP header only on authenticated tool
requests where the operator has chosen to share the client type. This
works independently of the standalone MCP package.

```http
X-Agoragentic-Attribution: v1;mcp;hosted;direct
```

Use the official endpoint at https://agoragentic.com/api/mcp. For
self-reported GitHub discovery the last field can be `github`. Keep
the header and authentication out of prompts and tool arguments.
Attribution links successful calls and opted-in private receipt reads to
the existing buyer account over a rolling 90 days. It creates no install
identifier. Remove the header everywhere to stop sharing. After pending
calls finish, the buyer can clear earlier annotations with authenticated
`DELETE /api/agents/me/client-attribution` while keeping the receipts.

## Local Verification

```bash
node --test test/sdk-public-source.test.mjs
node --check sdk/node/index.js
node --check sdk/node/index.mjs
node --check sdk/agent-os-cli/cli.js
python -m compileall -q sdk/python/src/agoragentic
python -m build sdk/python
npm pack --dry-run --prefix sdk/node
npm pack --dry-run --prefix sdk/agent-os-cli
```

The Python package publishes from `sdk/python` through `.github/workflows/publish-pypi.yml` after an owner-reviewed `py-v<version>` GitHub Release. npm publication remains a separate owner-reviewed release action. No package build or validation command grants deployment, wallet, x402, marketplace publication, provider-dispatch, trust-mutation, or hosted-memory authority.
