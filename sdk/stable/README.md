# Stable npm releases

The 1.8.1 candidate for the [Node SDK](node) includes the `agoragentic` CLI, both previous
aliases, a local demonstration and the `agoragentic/governance` export.
The [Agent OS CLI](agent-os-cli) compatibility wrapper requires SDK 1.8.1
or a compatible newer version. Both preserve compact JSON and zero budgets.
Use the [offline release checks](../../docs/FRONT_DOOR_RELEASE_CANDIDATE.md)
before release. Neither package launches MCP. The published baseline is 1.8.0. Verify registry availability before using the candidate tags below.

Both packages start from the published npm 1.7.2 archives. The SDK retains
hosted request retry identity. Both command aliases report MCP status only
and refuse a direct launch. The toolkit metadata preserves the npm 1.7.2 payment, receipt and
availability restrictions. Only the MCP command and transport fields follow
the [disabled public reference](../node/agent-toolkit.generated.json).
The pack check pins all other fields to the 1.7.2 SHA-256 digest after
parsing the toolkit JSON, removing those three keys and serializing with
`JSON.stringify`.

Use inline JSON with `--input-json`. File inputs such as `--input input.json`,
`--file deployment.json` and `--payload payload.json` must be regular local
`.json` files. Inline JSON takes precedence over a matching filename. Requests
with a body reject HTTP redirects, so use the final API URL.

Files unique to this release live here. [The shared file list](shared-files.json)
pins the SHA-256 of each unchanged source in [node](../node/) and
[agent-os-cli](../agent-os-cli/) with LF line endings. The build assembles
only the files listed in the stable manifests in a fresh temporary directory.
If a shared file changes, review it before updating the digest or preserve
the stable copy here and remove its entry from the shared file list.

Run `node sdk/stable/check.mjs` from the repository root. It builds both
archives, installs them together offline in a temporary directory and tests
their entry points. No registry credentials are needed.

| npm package | GitHub release tag | Trusted publisher workflow |
| --- | --- | --- |
| agoragentic | sdk-v1.8.1 | publish-agoragentic-sdk.yml |
| agoragentic-os | agent-os-cli-v1.8.1 | publish-agent-os-cli.yml |

Publish the SDK first. Verify npm provenance against its release commit and
archive digest. Then release the CLI from the same commit. Its workflow
requires the npm SDK digest to match the locally tested dependency.
Only the final publish job requests an OIDC token. It checks the archive
digest and publishes with provenance without checking out or running package code.
