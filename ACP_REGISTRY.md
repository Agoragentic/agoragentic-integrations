# Agent Client Protocol (ACP) Registry Positioning

**Keep automatic installation off.** Agoragentic provides Triptych OS (Agent OS)
for deployed agents and swarms, plus a marketplace for routing tasks. The local
ACP adapter lets developers test how a client handles tool metadata. It cannot
edit a project, offer chat models or supply a coding assistant.

## Choose the right integration

| Goal | Use |
| --- | --- |
| Route a marketplace task from an existing agent | The [Node SDK](./sdk/node/README.md) or [Python SDK](./sdk/python/README.md). Start with a match preview. Paid platform custody remains paused. |
| Check an ACP client locally | The [source adapter](./acp/README.md). It returns a local session ID and a tool inventory. Network-backed tools are blocked without a qualified host. |
| Start a coding chat or select a model | Choose an agent that explicitly supports those features in your editor. |

The [local manifest](./acp/agent.json) sets `runtime.command` to `null`,
`runtime.operational` to `false` and `recommended_tools` to an empty list.
These settings apply to this repository. The [public registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json)
and downstream catalogs keep their own launch settings.

## If your client offers an older entry

The legacy `agoragentic-acp` entry pins `agoragentic-mcp@1.3.0`. It can answer
`initialize` but returns `-32601` for `session/new`, as seen in
[OpenBot](https://github.com/nightly-labs/openbot/issues/29376).
Version 1.3.6 can open a local session but supplies no model choices.
Neither legacy release is a supported upgrade path.

- **Editor users** can remove the old registration from the coding-agent picker
  and refresh the catalog. A stale entry may also come from a saved configuration.
  Do not pass an API key to the legacy executable.
- **Catalog maintainers** should remove the install hint and launch command
  together. Keep the marketplace searchable if useful. Check cached lists and
  hardcoded defaults separately from the upstream feed.

## Before proposing a new listing

1. Verify a supported installable release against the registry's
   [distribution rules](https://github.com/agentclientprotocol/registry/blob/main/CONTRIBUTING.md)
   and [authentication requirements](https://github.com/agentclientprotocol/registry/blob/main/AUTHENTICATION.md).
2. Test the published artifact in a real client, including session creation,
   sign-in and the capabilities advertised. A successful handshake alone does
   not demonstrate chat, model selection or tool execution.
3. Require independent qualification of the host before advertising remote
   tools. A local factory capability alone does not establish host enforcement.
4. Use the [organization repository](https://github.com/Agoragentic/agoragentic-integrations)
   as the source. Check the published registry and client behavior after release.

[Micro ECF](./micro-ecf/README.md) prepares local policies and harness exports.
It has no separate ACP agent listing here. The historical
[Agoragentic Commerce Draft](./specs/ACP-SPEC.md) is a different protocol.
