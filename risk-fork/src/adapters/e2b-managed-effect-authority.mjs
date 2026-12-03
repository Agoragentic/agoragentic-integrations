// Private in-process capability shared only by the managed worker and E2B
// adapter/process boundary. It is not a production qualification or a guard
// against hostile code already running in this host process.
import { types as utilTypes } from 'node:util';

const AUTHORITIES = new WeakMap();

const METHOD_OPERATIONS = Object.freeze({
  createSavepoint: Object.freeze([
    'e2b.export.mkdir', 'e2b.export.write', 'e2b.export.chmod',
  ]),
  createFork: Object.freeze([
    'e2b.sandbox.create', 'e2b.sandbox.observe', 'e2b.sandbox.set_timeout',
    'e2b.sandbox.write', 'e2b.sandbox.read', 'e2b.sandbox.command_run',
  ]),
  executeInFork: Object.freeze([
    'e2b.sandbox.observe', 'e2b.sandbox.set_timeout', 'e2b.sandbox.write',
    'e2b.sandbox.read', 'e2b.sandbox.file_remove', 'e2b.sandbox.command_run',
  ]),
  getForkStatus: Object.freeze(['e2b.sandbox.observe']),
  destroyFork: Object.freeze(['e2b.sandbox.observe', 'e2b.sandbox.list', 'e2b.sandbox.kill']),
  verifyDestroyed: Object.freeze(['e2b.sandbox.observe', 'e2b.sandbox.list']),
  destroySavepoint: Object.freeze(['e2b.export.chmod', 'e2b.export.remove']),
  verifySavepointDestroyed: Object.freeze([]),
  recoveryLookup: Object.freeze(['e2b.sandbox.observe', 'e2b.sandbox.list']),
});

function stableBinding(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || utilTypes.isProxy(value)) {
    throw new TypeError('managed effect binding is required');
  }
  const keys = ['tenant_id', 'invocation_ref', 'provider_binding_hash', 'provider_recovery_key'];
  const own = Reflect.ownKeys(value);
  if (Object.getPrototypeOf(value) !== Object.prototype
    || own.length !== keys.length || own.some((key) => !keys.includes(key))) {
    throw new TypeError('managed effect binding must be a closed plain object');
  }
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')
      || typeof descriptor.value !== 'string' || !descriptor.value) {
      throw new TypeError('managed effect binding contains invalid data');
    }
  }
  return Object.freeze(Object.fromEntries(keys.map((key) => [key,
    Object.getOwnPropertyDescriptor(value, key).value])));
}

export function createManagedEffectAuthority({ binding, method, resourceRef, fence, isActive }) {
  if (typeof fence !== 'function' || typeof isActive !== 'function') {
    throw new TypeError('managed effect authority requires host fence callbacks');
  }
  const operations = METHOD_OPERATIONS[method];
  if (!operations) return null;
  if (typeof resourceRef !== 'string' || !resourceRef || resourceRef.length > 1_024) {
    throw new TypeError('managed effect authority requires an exact method and resource reference');
  }
  const authority = Object.freeze(Object.create(null));
  AUTHORITIES.set(authority, {
    binding: stableBinding({
      tenant_id: binding.tenant_id,
      invocation_ref: binding.invocation_ref,
      provider_binding_hash: binding.provider_binding_hash,
      provider_recovery_key: binding.provider_recovery_key,
    }), method, resourceRef, operations, fence, isActive, retired: false,
  });
  return authority;
}

export function retireManagedEffectAuthority(authority) {
  const state = AUTHORITIES.get(authority);
  if (state) state.retired = true;
}

export function isManagedEffectAuthority(value) {
  return AUTHORITIES.has(value);
}

export function assertManagedEffectAuthorityBinding(authority, binding) {
  const state = AUTHORITIES.get(authority);
  if (!state || state.retired || !state.isActive()) {
    throw new Error('managed effect authority is retired or inactive');
  }
  const current = stableBinding(binding);
  if (Object.keys(state.binding).some((key) => state.binding[key] !== current[key])) {
    throw new TypeError('managed effect authority binding does not match the adapter context');
  }
  return true;
}

export function assertManagedEffectAuthorityScope(authority, binding, method, resourceRef) {
  const state = AUTHORITIES.get(authority);
  if (!state || state.retired || !state.isActive()) {
    throw new Error('managed effect authority is retired or inactive');
  }
  const current = stableBinding(binding);
  if (state.method !== method || state.resourceRef !== resourceRef
    || Object.keys(state.binding).some((key) => state.binding[key] !== current[key])) {
    throw new TypeError('managed effect authority scope does not match the adapter context');
  }
  return true;
}

// Synchronous final check for the small gap after an awaited host fence and
// immediately before the caller dispatches a provider/filesystem effect.
export function assertManagedEffectAuthorityCurrent(authority, request) {
  const state = AUTHORITIES.get(authority);
  if (!state || state.retired || !state.isActive()) throw new Error('managed effect authority is retired or inactive');
  if (!request || typeof request !== 'object' || Array.isArray(request) || utilTypes.isProxy(request)) {
    throw new TypeError('managed effect request is invalid');
  }
  if (Object.getPrototypeOf(request) !== Object.prototype
    || Reflect.ownKeys(request).length !== 2
    || !Object.hasOwn(request, 'operation') || !Object.hasOwn(request, 'target')) {
    throw new TypeError('managed effect request must be closed');
  }
  const descriptors = Object.getOwnPropertyDescriptors(request);
  for (const descriptor of Object.values(descriptors)) {
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError('managed effect request must contain enumerable data fields');
    }
  }
  const operation = descriptors.operation.value;
  const target = descriptors.target.value;
  if (!state.operations.includes(operation) || target !== state.resourceRef) {
    throw new TypeError('managed effect operation or target is invalid');
  }
  return true;
}

export async function authorizeManagedEffect(authority, request) {
  assertManagedEffectAuthorityCurrent(authority, request);
  const state = AUTHORITIES.get(authority);
  const operation = request.operation;
  const target = request.target;
  await state.fence({ operation, target, binding: state.binding });
  assertManagedEffectAuthorityCurrent(authority, request);
  return Object.freeze({ authorized: true, operation, target });
}
