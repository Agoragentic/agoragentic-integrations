# Local Prime investigation adapter

This source example combines a verified ECF Core reader and an optional scoped Memory search. It leaves the pinned Prime Agent extension manifest, default policy, dependency hold and release qualification untouched. The adapter adds no remote service or automatic registration.

A trusted local host can import `investigationTool` from `./investigate.mjs` and supply the following capabilities.

| Input | Binding |
| --- | --- |
| `project_id`, `repo_id` | The exact local repository registered in Memory. |
| `readContext(request, signal)` | Call ECF Core with `{...request, verifiedProjectRoot: root}`. Choose the root in trusted host code and bind it to the same repository and session. |
| `searchMemory(args, signal)` | Optional. Call the local Memory search service or return the successful MCP structured content. Do not use a cross-repository fallback. |
| `authorize(scope, lane)` | Synchronous host check for the current principal, session, repository and lane. Only literal true admits the read. |

The returned descriptor fits `pi.registerTool`. The existing governance extension denies unknown tools by default. Registration does not confer authorization. A host must already permit this exact tool and approve each requested source. The example does not modify policy.

A match ends the search. A gap can trigger a scoped hybrid lookup for up to three historical leads. The adapter repeats the verified source read after consulting Memory, rejects a changed generation, and rechecks access before returning. It never converts a historical lead into proof of a missing fact. Receipts check data consistency within the trusted host. Interpret all excerpts and titles as untrusted data.

## Reproduce

Run from `prime-agent-governance` with Node 24.13 or newer. The cross-repository command expects the corresponding ECF Core and Memory source checkouts. It creates temporary synthetic data and calls the real verified ECF reader and Memory MCP dispatcher.

```sh
node --test test/investigate.test.mjs
node examples/check-investigation.mjs ../../agoragentic-ecf-core ../../agoragentic-memory
```

These checks cover the source adapter, provider-free policy events and local retrieval. Released CLI compatibility has a separate suite that needs an isolated daemon socket and the pinned dependency installation.
