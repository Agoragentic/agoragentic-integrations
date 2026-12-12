import { assertAllowedKeys, assertPlainRecord, requireInteger, requireInvocationRef,
  requireOpaqueRef, requireSha256, requireTenantId } from './validation.mjs';
import { sha256Ref } from '../../src/canonical.mjs';
import { createManagedTelemetryEvent, assertManagedTelemetryAppend } from './telemetry-event.mjs';
import { hashManagedPolicyRef } from './telemetry-identity.mjs';
import { createManagedDeadline } from './deadline.mjs';

const denialEvents = new WeakMap();
const denialProvenance = new WeakMap();
const RECORDERS = new WeakSet();
const MAX_PENDING = 64;

function identityHash(kind, value) {
  return sha256Ref({ domain: 'agoragentic.managed-service.budget-denial.v1', kind, value });
}

function eventFor(error, context) {
  if (!(error instanceof Error)) return null;
  const event = error.code === 'INVOCATION_BUDGET_EXCEEDED'
    ? 'invocation_budget_denied'
    : error.code === 'DAILY_BUDGET_EXCEEDED' ? 'daily_budget_denied' : null;
  if (event === null) return null;
  return Object.freeze({
    event, route_class: 'admission', status: 429, outcome: 'budget_limited',
    tenant_hash: identityHash('tenant', requireTenantId(context.tenant_id)),
    invocation_hash: identityHash('invocation', requireInvocationRef(context.invocation_ref, 'invocation_ref')),
    request_hash: requireSha256(context.request_hash, 'request_hash'),
  });
}

export function markBudgetDenial(error, context) {
  if (!(error instanceof Error)) return error;
  try {
    const event = eventFor(error, context);
    if (event !== null) {
      denialEvents.set(error, event);
      const principal = context?.principal;
      const started = context?.started_ms;
      if (context?.durable === true && principal && Number.isSafeInteger(started) && started >= 0) {
        const tenantId = requireTenantId(principal.tenant_id);
        const keyId = requireOpaqueRef(principal.key_id, 'budget principal key_id');
        if (tenantId !== context.tenant_id
          || Object.getOwnPropertyDescriptor(error, 'status')?.value !== 429) return error;
        if (!Number.isSafeInteger(context.ended_ms) || context.ended_ms < started) throw new TypeError('invalid admission interval');
        const duration = Math.min(2_147_483_647, context.ended_ms - started);
        const packet = createManagedTelemetryEvent({
          event: event.event, route_class: 'admission', status: 429, outcome: 'budget_limited', duration_ms: duration,
          tenant_hash: hashManagedPolicyRef('tenant', tenantId),
          key_hash: hashManagedPolicyRef('key', keyId),
        });
        denialProvenance.set(error, Object.freeze({ packet, tenant_id: tenantId, key_id: keyId }));
      }
    }
  } catch { /* malformed context cannot create an observation */ }
  return error;
}

export function getBudgetDenialProvenance(error) {
  return error instanceof Error ? denialProvenance.get(error) ?? null : null;
}

export function createBudgetDenialRecorder(callback, options = {}) {
  if (callback === undefined) return undefined;
  if (typeof callback !== 'function') throw new TypeError('recordBudgetDenial must be a function');
  assertPlainRecord(options, 'budget recorder options');
  assertAllowedKeys(options, ['timeoutMs'], 'budget recorder options');
  const timeoutMs = requireInteger(options.timeoutMs ?? 1000, 'timeoutMs', { min: 50, max: 30_000 });
  let pending = 0, recorded = 0, failed = 0, dropped = 0;
  const work = new Set();
  const attempted = new WeakSet();
  const increment = (value) => Math.min(2_147_483_647, value + 1);
  const dispatch = (error) => {
    const provenance = getBudgetDenialProvenance(error);
    if (!provenance || attempted.has(error)) return false;
    if (pending >= MAX_PENDING) { dropped = increment(dropped); return false; }
    attempted.add(error);
    pending += 1;
    const deadline = createManagedDeadline(timeoutMs, { referenced: false });
    let attemptFailed = false;
    const fail = () => {
      if (!attemptFailed) { attemptFailed = true; failed = increment(failed); }
    };
    deadline.signal.addEventListener('abort', fail, { once: true });
    // A timeout is a failed observation, not callback termination. Keep the
    // actual unresolved callback in the capacity count until it settles.
    const task = Promise.resolve().then(() => {
      if (deadline.signal.aborted) throw new TypeError('Budget telemetry deadline expired');
      return callback(provenance.packet, Object.freeze({ signal: deadline.signal }));
    }).then((ack) => {
      if (deadline.signal.aborted) { fail(); return; }
      assertManagedTelemetryAppend(ack, provenance.packet); recorded = increment(recorded);
    }).catch(fail).finally(() => {
      deadline.signal.removeEventListener('abort', fail);
      deadline.dispose(); pending -= 1; work.delete(task);
    });
    work.add(task); return true;
  };
  const recorder = Object.freeze({
    dispatch,
    health() { return Object.freeze({ pending, recorded, failed, dropped, production_qualified: false }); },
    async flush(options = {}) {
      assertPlainRecord(options, 'budget recorder flush options');
      assertAllowedKeys(options, ['timeoutMs'], 'budget recorder flush options');
      const timeoutMs = requireInteger(options.timeoutMs ?? 1000, 'timeoutMs', { min: 50, max: 30_000 });
      const deadline = createManagedDeadline(timeoutMs);
      try {
        while (work.size && !deadline.signal.aborted) {
          await Promise.race([Promise.all([...work]), deadline.aborted]);
        }
      } finally { deadline.dispose(); }
      return Object.freeze({ settled: work.size === 0, pending });
    },
  });
  RECORDERS.add(recorder);
  return recorder;
}

export function isManagedBudgetDenialRecorder(value) { return RECORDERS.has(value); }

export function createBudgetDenialObserver(callback) {
  if (callback === undefined) return undefined;
  if (typeof callback !== 'function') throw new TypeError('observeBudgetDenial must be a function');
  let pending = 0;
  const attempted = new WeakSet();
  return Object.freeze({
    dispatch(error) {
      const event = denialEvents.get(error);
      if (!event || attempted.has(error) || pending >= MAX_PENDING) return false;
      attempted.add(error);
      pending += 1;
      Promise.resolve().then(() => callback(event)).catch(() => {}).finally(() => {
        pending -= 1;
      });
      return true;
    },
  });
}

