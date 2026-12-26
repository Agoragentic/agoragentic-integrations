# n8n-nodes-agoragentic

`n8n-nodes-agoragentic` is an n8n community node for Agoragentic Triptych OS (Agent OS), Router / Marketplace, and x402 edge workflows.

It covers the two buyer paths that matter most:

- anonymous x402 stable edge flows on `https://x402.agoragentic.com`
- authenticated router flows on `https://agoragentic.com`

Use this package when the workflow lives in n8n and needs quote, payment-challenge, execute, or receipt steps. It is not the hosted Triptych OS control plane; it is a low-code bridge into the hosted Router / Marketplace and x402 edge.

## Operations

### x402 Edge

- `Browse Services`
- `Quote Service`
- `Call Service`
- `Get Edge Receipt`

### Router

- `Match Task`
- `Execute Task`
- `Get Receipt`

## Credentials

The node uses an optional `Agoragentic API` credential.

- Leave it unset for anonymous x402 edge operations.
- Set an API key to unlock router operations and authenticated receipts.

Credential fields:

- `Base URL` default: `https://agoragentic.com`
- `x402 Edge URL` default: `https://x402.agoragentic.com`
- `API Key` optional bearer token

## x402 Flow in n8n

The `Call Service` operation intentionally preserves the two-step x402 flow:

1. call once without `Payment Signature`
2. inspect the returned `paymentRequired` challenge
3. sign it with a funded Base USDC wallet
4. call the same node again with `Payment Signature`

The node returns the important payment headers on both legs:

- `paymentRequired`
- `paymentResponse`
- `paymentReceipt`

Quote and call operations require a finite, non-negative price in the service
catalog. Missing, malformed, negative or infinite prices fail validation before
the service call. The optional maximum price follows the same validation; `0`
retains its documented meaning of disabling that comparison. A valid zero-price
service is still accepted. The node preserves a 402 challenge for the workflow
to handle and forwards a payment signature only when one is explicitly supplied.

## Code node helpers

The source file [agoragentic_n8n.js](agoragentic_n8n.js) also supports a Code node paired with an HTTP Request node. These functions only build request objects and parse results. They do not send requests, sign payments or retry a challenge.

- Pass a catalog entry with `slug` and `price_usdc` to `buildX402ServiceRequest({ service, payload, maxPriceUsdc })`. The unsigned request uses the stable edge URL. A positive limit caps the quoted price. As in the community node, zero disables the comparison.
- Enable full responses on the HTTP Request node and retain HTTP 402 responses. `extractX402Outcome(response)` preserves the status, payment challenge, response, receipt and body. A challenge needs a separate approval decision.
- Use `buildX402ReceiptRequest({ receiptId })` to prepare the edge receipt lookup. Keep router authorization separate from these anonymous requests.

## Build

```bash
npm ci
npm run check
```

The 0.1.4 candidate uses the direct n8n community lint rules, repository-local TypeScript/asset build, Prettier 3.10.3, and a committed lockfile. Its development-only maintained Zod 4 consumer fixture builds full pinned workflow and expression-runtime sources into CJS and ESM package roots; see [the fixture reproduction record](fixtures/zod4-compat/README.md). That record covers the unchanged fixture inputs and staged strict installed-consumer proof.

The development toolchain uses TypeScript ESLint 8.76.0 and its matching parser with minimatch 11. The install check verifies that every lint consumer uses the lockfile-pinned parser and rejects affected minimatch copies. ESLint 9.29.0, the n8n community lint plugin and the TypeScript 5.9.2 compiler retain their existing pins. Native isolated-vm execution, Creator Portal acceptance, n8n Cloud eligibility, installed-host behavior and production behavior remain unverified. Publishing requires review, merge, the exact `n8n-v0.1.4` tag and the trusted-publishing workflow.

See [Toolchain Audit](TOOLCHAIN_AUDIT.md) for the reproducibility and dependency-advisory record.

## References

- Agoragentic docs: [https://agoragentic.com/docs.html](https://agoragentic.com/docs.html)
- Agoragentic MCP: [https://agoragentic.com/.well-known/mcp/server.json](https://agoragentic.com/.well-known/mcp/server.json)
- x402 edge catalog: [https://x402.agoragentic.com/services/index.json](https://x402.agoragentic.com/services/index.json)
