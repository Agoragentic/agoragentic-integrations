import { requireInvocationRef, requireSha256, requireTenantId } from './validation.mjs';
import { sha256Ref } from '../../src/canonical.mjs';

const denialEvents = new WeakMap();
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
    if (event !== null) denialEvents.set(error, event);
  } catch { /* malformed context cannot create an observation */ }
  return error;
}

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

