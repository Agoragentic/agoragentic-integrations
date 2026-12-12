import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixture, invocationRequest } from './helpers.mjs';
import { sha256Ref } from '../../src/canonical.mjs';
import { createManagedRequestPolicy } from '../src/request-policy.mjs';
import { createManagedServiceHttpHandler } from '../src/http-handler.mjs';
import { TEST_TOKEN } from './helpers.mjs';

const settleObserver = () => new Promise((resolve) => setImmediate(resolve));

test('direct memory admission budget denials invoke the trusted observer without reserving work', async () => {
  const events = [];
  const fixture = await createFixture({ invocationBudget: 100_000, tenantInvocationBudget: 50_000,
    dailyBudget: 100_000,
    observeBudgetDenial: (event) => events.push(event) });
  await assert.rejects(fixture.controlPlane.admitInvocation(fixture.principal, invocationRequest()),
    (error) => error.code === 'INVOCATION_BUDGET_EXCEEDED' && error.status === 429);
  await settleObserver();
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    event: 'invocation_budget_denied', route_class: 'admission', status: 429,
    outcome: 'budget_limited',
    tenant_hash: sha256Ref({ domain: 'agoragentic.managed-service.budget-denial.v1', kind: 'tenant', value: 'tenant_alpha' }),
    invocation_hash: sha256Ref({ domain: 'agoragentic.managed-service.budget-denial.v1', kind: 'invocation', value: 'rfi_0001' }),
    request_hash: events[0].request_hash,
  });
  assert.equal(await fixture.store.getInvocation('tenant_alpha', 'rfi_0001'), null);
  assert.equal(await fixture.store.getAuditSnapshot('tenant_alpha', 'rfi_0001'), null);
});

test('direct memory daily denial preserves original error and no reservation', async () => {
  const events = []; const fixture = await createFixture({ invocationBudget: 100_000, dailyBudget: 100_000,
    observeBudgetDenial: (event) => events.push(event) });
  await fixture.controlPlane.admitInvocation(fixture.principal, invocationRequest());
  await assert.rejects(fixture.controlPlane.admitInvocation(fixture.principal,
    invocationRequest({ idempotency_key: 'idempotency-key-00000002' })),
  (error) => error.code === 'DAILY_BUDGET_EXCEEDED' && error.status === 429);
  await settleObserver();
  assert.equal(events.length, 1); assert.equal(events[0].event, 'daily_budget_denied');
  assert.equal(await fixture.store.getInvocation('tenant_alpha', 'rfi_0002'), null);
});

test('observer failure cannot change direct admission denial', async () => {
  const fixture = await createFixture({ invocationBudget: 100_000, tenantInvocationBudget: 50_000,
    observeBudgetDenial: () => { throw new Error('observer unavailable'); } });
  await assert.rejects(fixture.controlPlane.admitInvocation(fixture.principal, invocationRequest()),
    (error) => error.code === 'INVOCATION_BUDGET_EXCEEDED' && error.status === 429);
});

test('rejected async observer cannot change direct admission denial', async () => {
  const fixture = await createFixture({ invocationBudget: 100_000, tenantInvocationBudget: 50_000,
    observeBudgetDenial: () => Promise.reject(new Error('observer unavailable')) });
  await assert.rejects(fixture.controlPlane.admitInvocation(fixture.principal, invocationRequest()),
    (error) => error.code === 'INVOCATION_BUDGET_EXCEEDED' && error.status === 429);
});

test('unmarked dependency 429s are never reported as budget denials', async () => {
  const events = [];
  const fixture = await createFixture({ observeBudgetDenial: (event) => events.push(event) });
  const error = Object.assign(new Error('pool throttled'), { code: 'DAILY_BUDGET_EXCEEDED', status: 429 });
  // A dependency-shaped error is not marked by either admission cap branch;
  // exercise the real store catch/dispatcher with a pre-admission clock failure.
  await assert.rejects(fixture.store.admitInvocation({ tenant_id: 'tenant_alpha' }, {
    clock: () => { throw error; },
  }), (observed) => observed === error);
  await settleObserver();
  assert.deepEqual(events, []);
});

test('the same captured budget error is attempted only once through the real store catch path', async () => {
  const events = [];
  const fixture = await createFixture({ invocationBudget: 100_000, tenantInvocationBudget: 50_000,
    observeBudgetDenial: (event) => events.push(event) });
  let captured;
  await assert.rejects(fixture.controlPlane.admitInvocation(fixture.principal, invocationRequest()),
    (error) => { captured = error; return error.code === 'INVOCATION_BUDGET_EXCEEDED'; });
  await assert.rejects(fixture.store.admitInvocation({ tenant_id: 'tenant_alpha' }, {
    clock: () => { throw captured; },
  }), (error) => error === captured);
  await settleObserver();
  assert.equal(events.length, 1);
});

test('independent observers each receive a denial and each caps actual pending callbacks at 64', async () => {
  const pending = [];
  const callback = () => new Promise((resolve) => pending.push(resolve));
  const first = await createFixture({ tenantInvocationBudget: 100, observeBudgetDenial: callback });
  const second = await createFixture({ tenantInvocationBudget: 100, observeBudgetDenial: callback });
  const deny = async (fixture, suffix) => assert.rejects(
    fixture.controlPlane.admitInvocation(fixture.principal, invocationRequest({
      idempotency_key: `saturation-${suffix}-${'x'.repeat(12)}`,
      estimated_cost_micros: 101,
    })), { code: 'INVOCATION_BUDGET_EXCEEDED' },
  );
  for (let index = 0; index < 64; index += 1) await deny(first, String(index).padStart(2, '0'));
  await deny(first, '64');
  await deny(second, 'other');
  assert.equal(pending.length, 65);
  pending.splice(0).forEach((resolve) => resolve());
});

test('HTTP policy fallback records a denial when its direct observer is saturated', async () => {
  const pending = [];
  const f = await createFixture({ tenantInvocationBudget: 100,
    observeBudgetDenial: () => new Promise((resolve) => pending.push(resolve)) });
  for (let index = 0; index < 64; index += 1) {
    await assert.rejects(f.controlPlane.admitInvocation(f.principal, invocationRequest({
      idempotency_key: `http-saturation-${String(index).padStart(2, '0')}-${'x'.repeat(8)}`,
      estimated_cost_micros: 101,
    })), { code: 'INVOCATION_BUDGET_EXCEEDED' });
  }
  const events = [];
  const policy = createManagedRequestPolicy({
    readControl: async () => ({ enabled: true, epoch: 0 }),
    consumeRateLimit: async () => ({ allowed: true, retry_after_seconds: 0 }),
    observeBudgetDenials: true,
    emitTelemetry: (event) => events.push(event),
  });
  const handler = createManagedServiceHttpHandler({
    controlPlane: f.controlPlane, authenticator: f.authenticator, requestPolicy: policy,
  });
  const result = await handler({ method: 'POST', path: '/v1/invocations',
    headers: { authorization: `Bearer ${TEST_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(invocationRequest({ idempotency_key: 'http-saturation-fallback-0001' })) });
  assert.equal(result.status, 429);
  await policy.flushTelemetry();
  assert.equal(events.filter((event) => event.outcome === 'budget_limited').length, 1);
  pending.splice(0).forEach((resolve) => resolve());
});
