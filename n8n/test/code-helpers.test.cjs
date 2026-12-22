'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  buildMatchRequest, buildExecuteRequest, extractMarketplaceReceipt,
  buildX402ServiceRequest, buildX402ReceiptRequest, extractX402Outcome,
} = require('../agoragentic_n8n.js');

test('an edge request uses the catalog slug, not the supplied URL or router headers', () => {
  const service = { slug: 'demo/one', price_usdc: '0.12', payable_url: 'https://unused.invalid/' };
  const request = buildX402ServiceRequest({
    service, payload: { value: 0 }, maxPriceUsdc: '0.12', apiKey: 'ignored', paymentSignature: 'ignored',
  });
  assert.deepEqual(request, {
    method: 'POST', url: 'https://x402.agoragentic.com/v1/demo%2Fone',
    headers: { 'Content-Type': 'application/json' }, body: { value: 0 },
  });
  assert.throws(() => buildX402ServiceRequest({ service, maxPriceUsdc: 0.11 }), /exceeds/);
  assert.doesNotThrow(() => buildX402ServiceRequest({ service, maxPriceUsdc: 0 }));
  assert.doesNotThrow(() => buildX402ServiceRequest({ service: { ...service, price_usdc: 0 } }));
});

test('invalid input cannot produce a service or receipt request', () => {
  const service = { slug: 'demo', price_usdc: 0 };
  for (const price of [false, null, -1, '', '  ', 'unknown', Infinity, NaN]) {
    assert.throws(() => buildX402ServiceRequest({ service: { ...service, price_usdc: price } }), /Quoted price/);
    assert.throws(() => buildX402ServiceRequest({ service, maxPriceUsdc: price }), /Max price/);
  }
  assert.throws(() => buildX402ServiceRequest({ service: { slug: 'demo' } }), /Quoted price/);
  for (const id of [undefined, ' ', 0, '.', '..']) {
    assert.throws(() => buildX402ReceiptRequest({ receiptId: id }), /receipt ID/);
    assert.throws(() => buildX402ServiceRequest({ service: { ...service, slug: id } }), /service slug/);
  }
  assert.throws(() => buildX402ServiceRequest({ service, payload: [] }), /Payload/);
});

test('raw HTTP and community node responses retain 402, receipt and body data', () => {
  assert.deepEqual(extractX402Outcome({
    statusCode: 402, headers: { 'PAYMENT-Required': 'challenge' }, body: { reason: 'payment required' },
  }), {
    statusCode: 402, paymentRequired: 'challenge', paymentResponse: null,
    paymentReceipt: null, data: { reason: 'payment required' },
  });
  const paid = { statusCode: 200, paymentRequired: null, paymentResponse: 'response', paymentReceipt: 'demo/a', data: false };
  assert.deepEqual(extractX402Outcome({
    statusCode: 200, headers: { paymentResponse: 'response', paymentReceipt: 'demo/a' }, data: false,
  }), paid);
  assert.deepEqual(extractX402Outcome({
    statusCode: 200, headers: { 'Payment-Response': 'response', 'payment-receipt': 'demo/a' }, body: false,
  }), paid);
  assert.deepEqual(buildX402ReceiptRequest({ receiptId: paid.paymentReceipt }), {
    method: 'GET', url: 'https://x402.agoragentic.com/v1/receipts/demo%2Fa',
  });
});

test('existing router helpers still use the router and normalize receipts', () => {
  const input = { task: 'a b', apiKey: 'demo' };
  assert.equal(buildMatchRequest(input).url, 'https://agoragentic.com/api/execute/match?task=a+b');
  assert.equal(buildExecuteRequest(input).url, 'https://agoragentic.com/api/execute');
  assert.equal(extractMarketplaceReceipt({ receipt: { id: 'r' } }).receiptId, 'r');
});
