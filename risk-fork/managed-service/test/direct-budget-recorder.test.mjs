import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBudgetDenialRecorder, getBudgetDenialProvenance, markBudgetDenial } from '../src/budget-observation.mjs';
import { createManagedRequestPolicy } from '../src/request-policy.mjs';
import { managedError } from '../src/validation.mjs';
import { sha256Ref } from '../../src/canonical.mjs';
import { createFixture, invocationRequest } from './helpers.mjs';

async function deny(fixture, id = 'recorder-denial-00000001') {
  let denied;
  await assert.rejects(fixture.controlPlane.admitInvocation(fixture.principal,
    invocationRequest({ idempotency_key: id })), (error) => {
    denied = error;
    return error.code === 'INVOCATION_BUDGET_EXCEEDED' && error.status === 429;
  });
  return denied;
}
async function bounded(promise, ms = 2000) {
  let timer;
  const result = await Promise.race([promise, new Promise((resolve) => {
    timer = setTimeout(() => resolve('test_deadline'), ms);
  })]).finally(() => clearTimeout(timer));
  assert.notEqual(result, 'test_deadline', 'operation must return before independent test deadline');
  return result;
}
const ack = (packet) => ({ event_ref: packet.event_ref, persisted: true });

test('durable recorder timeout retains capacity and late valid ACKs never become success', async () => {
  const fixture = await createFixture({ tenantInvocationBudget: 50_000, recordBudgetDenial: ack });
  const unresolved = [];
  const recorder = createBudgetDenialRecorder((packet, { signal }) => new Promise((resolve) => {
    unresolved.push({ packet, signal, resolve });
  }), { timeoutMs: 50 });
  const errors = [];
  try {
    for (let i = 0; i < 65; i += 1) {
      errors.push(await deny(fixture, `recorder-capacity-${String(i).padStart(4, '0')}`));
      assert.equal(recorder.dispatch(errors[i]), i < 64);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unresolved.length, 64);
    assert.deepEqual(await bounded(recorder.flush({ timeoutMs: 50 })), { settled: false, pending: 64 });
    await delay(65);
    assert.equal(unresolved.every(({ signal }) => signal.aborted), true);
    assert.deepEqual(recorder.health(), { pending: 64, recorded: 0, failed: 64, dropped: 1, production_qualified: false });
    assert.equal(recorder.dispatch(errors[64]), false, 'expired callbacks still occupy actual capacity');
    const other = createBudgetDenialRecorder(ack);
    assert.equal(other.dispatch(errors[64]), true, 'capacity is per recorder');
    await bounded(other.flush());
    assert.equal(other.health().recorded, 1);
    assert.equal(recorder.dispatch(errors[0]), false, 'one original error is not rescheduled');
  } finally {
    unresolved.forEach(({ packet, resolve }) => resolve(ack(packet)));
    await bounded(recorder.flush());
    await bounded(fixture.store.flushBudgetDenials());
  }
  assert.equal(recorder.health().pending, 0);
  assert.equal(recorder.health().recorded, 0);
  assert.equal(recorder.health().failed, 64);
});

test('HTTP reuses the entire immutable direct packet and rejects both principal mismatch dimensions', async () => {
  const direct = [], emitted = [];
  const fixture = await createFixture({ tenantInvocationBudget: 50_000,
    recordBudgetDenial: (packet) => { direct.push(packet); return ack(packet); } });
  const policy = createManagedRequestPolicy({ readControl: async () => ({ enabled: true, epoch: 0 }),
    consumeRateLimit: async () => ({ allowed: true, retry_after_seconds: 0 }),
    emitTelemetry: (packet) => emitted.push(packet), observeBudgetDenials: true });
  const matching = await policy.beforeMutation({ principal: fixture.principal, routeClass: 'admission' });
  const otherKey = await policy.beforeMutation({ principal: fixture.sameTenantPrincipal, routeClass: 'admission' });
  const otherTenant = await policy.beforeMutation({ principal: { ...fixture.principal, tenant_id: 'tenant_other' }, routeClass: 'admission' });
  const error = await deny(fixture);
  assert.equal(policy.observeAdmissionDenial(otherKey, error), false);
  assert.equal(policy.observeAdmissionDenial(otherTenant, error), false);
  assert.equal(policy.observeAdmissionDenial(matching, error), true);
  assert.equal(policy.observeAdmissionDenial(matching, error), false);
  await bounded(policy.flushTelemetry()); await bounded(fixture.store.flushBudgetDenials());
  const budget = emitted.filter((packet) => packet.outcome === 'budget_limited');
  assert.equal(direct.length, 1); assert.equal(budget.length, 1);
  assert.deepEqual(budget[0], direct[0]);
  assert.equal(Object.isFrozen(direct[0]), true);
  assert.deepEqual(Object.keys(direct[0]).sort(), ['duration_ms', 'event', 'event_ref', 'key_hash', 'outcome', 'route_class', 'status', 'tenant_hash']);
});

test('default direct diagnostics do not mint v5 provenance; malformed timing or identity cannot mint it', async () => {
  const fixture = await createFixture({ tenantInvocationBudget: 50_000, observeBudgetDenial: () => {} });
  assert.equal(getBudgetDenialProvenance(await deny(fixture)), null);
  const context = { tenant_id: 'tenant_alpha', invocation_ref: 'rfi_synthetic', request_hash: sha256Ref('synthetic request'),
    principal: { tenant_id: 'tenant_alpha', key_id: 'key_alpha' }, started_ms: 10, ended_ms: 16, durable: true };
  for (const override of [
    { ended_ms: undefined }, { ended_ms: 9 }, { ended_ms: NaN }, { started_ms: -1 },
    { principal: { tenant_id: 'tenant_other', key_id: 'key_alpha' } },
    { principal: { tenant_id: 'tenant_alpha', key_id: '../invalid' } },
  ]) {
    const error = managedError('synthetic cap', 'INVOCATION_BUDGET_EXCEEDED', 429);
    assert.equal(markBudgetDenial(error, { ...context, ...override }), error);
    assert.equal(getBudgetDenialProvenance(error), null);
  }
  const valid = managedError('synthetic cap', 'INVOCATION_BUDGET_EXCEEDED', 429);
  markBudgetDenial(valid, context);
  assert.equal(getBudgetDenialProvenance(valid).packet.duration_ms, 6);
});

test('durable recorder validates options and ACKs without admitting or disclosing work', async () => {
  assert.throws(() => createBudgetDenialRecorder(ack, { clock: () => 0 }), TypeError);
  for (const timeoutMs of [0, 49, 30_001, NaN, Infinity]) {
    assert.throws(() => createBudgetDenialRecorder(ack, { timeoutMs }), TypeError);
  }
  const fixture = await createFixture({ tenantInvocationBudget: 50_000, recordBudgetDenial: ack });
  const error = await deny(fixture);
  for (const callback of [() => { throw new Error('synthetic failure'); }, () => Promise.reject(new Error('synthetic failure')),
    () => ({ event_ref: 'wrong', persisted: true }), (packet) => ({ event_ref: packet.event_ref, persisted: false }),
    (packet) => ({ ...ack(packet), extra: true })]) {
    const recorder = createBudgetDenialRecorder(callback);
    assert.equal(recorder.dispatch(error), true);
    assert.equal(recorder.dispatch(error), false);
    assert.deepEqual(await bounded(recorder.flush()), { settled: true, pending: 0 });
    assert.equal(recorder.health().recorded, 0); assert.equal(recorder.health().failed, 1);
    await assert.rejects(recorder.flush({ timeoutMs: 30_001 }), TypeError);
    await assert.rejects(recorder.flush({ unknown: true }), TypeError);
  }
  assert.equal(error.code, 'INVOCATION_BUDGET_EXCEEDED'); assert.equal(error.status, 429);
  assert.equal(await fixture.store.getInvocation('tenant_alpha', 'rfi_0001'), null);
});
