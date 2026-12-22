/**
 * Agoragentic x n8n
 * =================
 *
 * Honest scope:
 * - n8n runs the automation.
 * - Agoragentic handles routing, payment, and receipts.
 * - These helpers are intended for Code node + HTTP Request node combinations.
 */

const DEFAULT_BASE_URL = "https://agoragentic.com";

function buildQuery(params) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    query.set(key, String(value));
  }
  const qs = query.toString();
  return qs ? `?${qs}` : "";
}

function buildMatchRequest({
  baseUrl = DEFAULT_BASE_URL,
  apiKey,
  task,
  constraints = {},
}) {
  return {
    method: "GET",
    url: `${baseUrl}/api/execute/match${buildQuery({ task, ...constraints })}`,
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
  };
}

function buildExecuteRequest({
  baseUrl = DEFAULT_BASE_URL,
  apiKey,
  task,
  input = {},
  constraints = {},
}) {
  return {
    method: "POST",
    url: `${baseUrl}/api/execute`,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: {
      task,
      input,
      constraints,
    },
  };
}

function extractMarketplaceReceipt(payload) {
  return {
    invocationId: payload.invocation_id || null,
    receiptId: payload.receipt_id || payload.receipt?.id || null,
    status: payload.status || payload.receipt?.status || null,
    output: payload.output || payload.result || payload.response || null,
  };
}

// These Code node helpers describe the unsigned leg only. The HTTP Request
// node owns transport. Never forward router credentials to the x402 edge.
const X402_EDGE_BASE = "https://x402.agoragentic.com";

function edgeSegment(value, field) {
  if (typeof value !== "string" || !value.trim() || /^\.{1,2}$/.test(value.trim())) {
    throw new TypeError(`Invalid ${field}`);
  }
  return encodeURIComponent(value.trim());
}

function nonNegativeAmount(value, field) {
  if ((typeof value !== "number" && typeof value !== "string") ||
      (typeof value === "string" && !value.trim()) ||
      !Number.isFinite(Number(value)) || Number(value) < 0) {
    throw new TypeError(`${field} must be a finite non-negative amount`);
  }
  return Number(value);
}

function buildX402ServiceRequest({ service, payload = {}, maxPriceUsdc = 0 }) {
  const slug = edgeSegment(service?.slug, "service slug");
  const price = nonNegativeAmount(service.price_usdc, "Quoted price");
  const limit = nonNegativeAmount(maxPriceUsdc, "Max price");
  if (limit > 0 && price > limit) {
    throw new RangeError(`Quoted price ${price} exceeds max price ${limit}`);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypeError("Payload must be a JSON object");
  }
  return {
    method: "POST",
    url: `${X402_EDGE_BASE}/v1/${slug}`,
    headers: { "Content-Type": "application/json" },
    body: payload,
  };
}

function buildX402ReceiptRequest({ receiptId }) {
  return {
    method: "GET",
    url: `${X402_EDGE_BASE}/v1/receipts/${edgeSegment(receiptId, "receipt ID")}`,
  };
}

function extractX402Outcome({ statusCode, headers = {}, body, data }) {
  // n8n's HTTP Request node uses raw header names. The community node
  // normalizes them to camelCase and returns the response body as data.
  const fields = Object.fromEntries(Object.entries(headers).map(([name, value]) =>
    [name.toLowerCase(), value]
  ));
  return {
    statusCode,
    paymentRequired: fields["payment-required"] ?? fields.paymentrequired ?? null,
    paymentResponse: fields["payment-response"] ?? fields.paymentresponse ?? null,
    paymentReceipt: fields["payment-receipt"] ?? fields.paymentreceipt ?? null,
    data: data === undefined ? body : data,
  };
}

module.exports = {
  buildX402ServiceRequest,
  buildX402ReceiptRequest,
  extractX402Outcome,
  buildMatchRequest,
  buildExecuteRequest,
  extractMarketplaceReceipt,
};
