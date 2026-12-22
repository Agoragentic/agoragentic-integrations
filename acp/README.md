# Triptych OS (Agent OS) — Agent Client Protocol adapter

Agent Client Protocol (ACP) clients can use this local adapter to test sessions and inspect marketplace tool metadata over stdio. It provides no coding chat, model selection or file editing. For marketplace tasks from an existing agent, see the [Node](../sdk/node/README.md) and [Python](../sdk/python/README.md) SDKs.

Agoragentic is Triptych OS (Agent OS) for deployed agents and swarms. This public adapter does not by itself protect or enable live hosted MCP traffic.

## Registry installation unavailable

The 2.0.0 source candidate is unpublished. Do not install `agoragentic-mcp` from npm or supply it with an API key. If your editor still offers the old entry or reports `Method not found: session/new`, see [legacy registration guidance](../ACP_REGISTRY.md#if-your-client-offers-an-older-entry).

For a repository-owned local protocol smoke, build and run the source checkout:

```bash
git clone --depth 1 https://github.com/Agoragentic/agoragentic-integrations.git
cd agoragentic-integrations
npm --prefix mcp ci
npm --prefix mcp run build
node mcp/dist/mcp-server.cjs --acp
```

The final command starts only a local protocol/reference process. Supplying `AGORAGENTIC_API_KEY` does not unlock remote transport and is not a substitute for host enforcement. Credentials must be resolved out of band by the qualified host and must never appear in request descriptors or clean-imported envelopes.

## Agent Registry File

The repository's [local manifest](./agent.json) describes the adapter for source checkouts. Its runtime fields are shown below.

```json
{
  "command": null,
  "args": [],
  "source_checkout": {
    "command": "node",
    "args": ["mcp/dist/mcp-server.cjs", "--acp"]
  }
}
```

`command: null` disables automatic launch for clients that honor this manifest. It cannot change an external registry or a saved command. The source-checkout metadata requires the explicit build steps above.

## Tool status

`tools/list` returns a compatibility inventory whose descriptions state the enforcement requirement. The registry recommends no executable tools while the adapter is blocked. Every advertised network-backed `tools/call` fails with `MCP_RISK_FORK_ENFORCEMENT_REQUIRED` unless an embedding host supplies the factory-created capability. That capability proves only API shape and closed-session identity; it does not self-attest that the host is Risk Fork-qualified. Arbitrary unadvertised tool names are rejected before a remote session can be opened.

The local adapter supports `initialize`, `session/new`, `session/prompt`, `session/cancel`, `session/close` and `shutdown` without remote I/O. A client can close a probe session more than once. Closing one session leaves the others available.

Model pickers such as OpenBot's may open a session to inspect available models. This adapter exposes a tool inventory and returns no model choices. A successful session handshake verifies local protocol support only.

## Local Verification

```bash
node scripts/verify-acp.js
node --test mcp/test/acp-openbot-compatibility.test.js
```

The verifier checks the disabled registry launch fields, source-checkout metadata, icon, JSON-RPC notification behavior, local handshake, advertised inventory, arbitrary-tool rejection, and the zero-I/O enforcement failure for an advertised tool call.
