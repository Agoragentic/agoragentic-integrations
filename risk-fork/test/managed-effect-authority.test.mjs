import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertManagedEffectAuthorityCurrent,
  assertManagedEffectAuthorityBinding,
  assertManagedEffectAuthorityScope,
  authorizeManagedEffect,
  createManagedEffectAuthority,
  isManagedEffectAuthority,
  retireManagedEffectAuthority,
} from '../src/adapters/e2b-managed-effect-authority.mjs';

// These unit tests establish process-local capability behavior only. The
// connected worker tests must separately exercise actual credential/lease state.
const binding = () => ({
  tenant_id: 'tenant_capability_fixture',
  invocation_ref: 'invocation_capability_fixture',
  provider_binding_hash: `sha256:${'a'.repeat(64)}`,
  provider_recovery_key: 'recovery_capability_fixture',
});
const operations = [
  'e2b.sandbox.observe', 'e2b.sandbox.list', 'e2b.sandbox.kill',
  'e2b.export.chmod', 'e2b.export.remove',
  'e2b.export.mkdir', 'e2b.export.write', 'e2b.sandbox.create',
  'e2b.sandbox.set_timeout', 'e2b.sandbox.write', 'e2b.sandbox.read',
  'e2b.sandbox.file_remove', 'e2b.sandbox.command_run',
];
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
function fixture(overrides = {}) {
  const calls = [];
  const authority = createManagedEffectAuthority({
    binding: binding(),
    method: 'destroyFork',
    resourceRef: 'e2b-sandbox:fixture-one',
    isActive: () => true,
    fence: async (request) => { calls.push(request); },
    ...overrides,
  });
  return { authority, calls };
}
const request = (operation = 'e2b.sandbox.kill', target = 'e2b-sandbox:fixture-one') => ({
  operation, target,
});

test('managed effect authority is an opaque original process-local capability', async () => {
  const { authority, calls } = fixture();
  assert.equal(isManagedEffectAuthority(authority), true);
  assert.equal(Object.isFrozen(authority), true);
  assert.equal(Object.getPrototypeOf(authority), null);
  assert.deepEqual(Reflect.ownKeys(authority), []);
  for (const forged of [{}, { ...authority }, new Proxy(authority, {}), null]) {
    assert.equal(isManagedEffectAuthority(forged), false);
    await assert.rejects(authorizeManagedEffect(forged, request()));
  }
  assert.equal(calls.length, 0, 'forged objects cannot reach the host fence');
  const accepted = await authorizeManagedEffect(authority, request());
  assert.deepEqual(accepted, { authorized: true, ...request() });
  assert.equal(Object.isFrozen(accepted), true);
  assert.equal(calls.length, 1);
});

test('each originating method has only its required internal operation set', async () => {
  const matrix = {
    createSavepoint: ['e2b.export.mkdir', 'e2b.export.write', 'e2b.export.chmod'],
    createFork: ['e2b.sandbox.create', 'e2b.sandbox.observe', 'e2b.sandbox.set_timeout',
      'e2b.sandbox.write', 'e2b.sandbox.read', 'e2b.sandbox.command_run'],
    executeInFork: ['e2b.sandbox.observe', 'e2b.sandbox.set_timeout', 'e2b.sandbox.write',
      'e2b.sandbox.read', 'e2b.sandbox.file_remove', 'e2b.sandbox.command_run'],
    getForkStatus: ['e2b.sandbox.observe'],
    destroyFork: ['e2b.sandbox.observe', 'e2b.sandbox.list', 'e2b.sandbox.kill'],
    verifyDestroyed: ['e2b.sandbox.observe', 'e2b.sandbox.list'],
    destroySavepoint: ['e2b.export.chmod', 'e2b.export.remove'],
    verifySavepointDestroyed: [],
    recoveryLookup: ['e2b.sandbox.observe', 'e2b.sandbox.list'],
  };
  for (const [method, allowed] of Object.entries(matrix)) {
    const { authority, calls } = fixture({ method });
    for (const operation of operations) {
      if (allowed.includes(operation)) {
        await authorizeManagedEffect(authority, request(operation));
      } else {
        const before = calls.length;
        await assert.rejects(authorizeManagedEffect(authority, request(operation)));
        assert.equal(calls.length, before, `${method} must deny ${operation} before renewal`);
      }
    }
    assert.deepEqual(calls.map(({ operation }) => operation), operations.filter((operation) => allowed.includes(operation)));
  }
  for (const method of ['collectEvidence', 'collectDiff', 'unknownMethod']) {
    assert.equal(fixture({ method }).authority, null, 'no cleanup capability for another provider method');
  }
});

test('creation, execution and status authority bind all four stable identity fields before effects', () => {
  for (const method of ['createSavepoint', 'createFork', 'executeInFork', 'getForkStatus']) {
    const { authority, calls } = fixture({ method });
    assert.equal(assertManagedEffectAuthorityBinding(authority, binding()), true);
    assert.equal(assertManagedEffectAuthorityScope(authority, binding(), method, 'e2b-sandbox:fixture-one'), true);
    assert.throws(() => assertManagedEffectAuthorityScope(authority, binding(), 'recoveryLookup', 'e2b-sandbox:fixture-one'));
    assert.throws(() => assertManagedEffectAuthorityScope(authority, binding(), method, 'e2b-sandbox:fixture-two'));
    for (const key of Object.keys(binding())) {
      assert.throws(() => assertManagedEffectAuthorityBinding(authority, { ...binding(), [key]: 'other-resource-identity' }),
        /binding/);
    }
    let reads = 0;
    const accessor = binding();
    Object.defineProperty(accessor, 'tenant_id', { enumerable: true, get() { reads += 1; return binding().tenant_id; } });
    for (const invalid of [accessor, new Proxy(binding(), {}), { ...binding(), extra: true }, Object.create(binding())]) {
      assert.throws(() => assertManagedEffectAuthorityBinding(authority, invalid));
    }
    assert.equal(reads, 0);
    assert.equal(calls.length, 0);
    retireManagedEffectAuthority(authority);
    assert.throws(() => assertManagedEffectAuthorityBinding(authority, binding()), /retired/);
  }
});

test('managed effect authority rejects other resource references and extra fields', async () => {
  const { authority, calls } = fixture();
  for (const target of ['e2b-sandbox:fixture-two', 'e2b-sandbox:fixture-one/child', '', null]) {
    await assert.rejects(authorizeManagedEffect(authority, request('e2b.sandbox.kill', target)));
  }
  await assert.rejects(authorizeManagedEffect(authority, { ...request(), authority: true }));
  assert.equal(calls.length, 0);
});

test('managed effect requests must be plain data without accessors or proxies', async () => {
  const { authority, calls } = fixture();
  let accessorReads = 0;
  const getter = { target: 'e2b-sandbox:fixture-one' };
  Object.defineProperty(getter, 'operation', {
    enumerable: true,
    get() { accessorReads += 1; return 'e2b.sandbox.kill'; },
  });
  for (const malformed of [
    getter,
    new Proxy(request(), {}),
    Object.assign(Object.create({ inherited: true }), request()),
  ]) {
    await assert.rejects(authorizeManagedEffect(authority, malformed));
  }
  assert.equal(accessorReads, 0, 'request validation must not execute an accessor');
  assert.equal(calls.length, 0, 'non-data requests cannot reach the fence');
});

test('retirement rejects both new and already-waiting capability uses', async () => {
  const entered = deferred();
  const finishFence = deferred();
  let fenceCalls = 0;
  const { authority } = fixture({ fence: async () => {
    fenceCalls += 1; entered.resolve(); await finishFence.promise;
  } });
  const pending = authorizeManagedEffect(authority, request());
  const rejection = assert.rejects(pending, /retired/);
  await entered.promise;
  retireManagedEffectAuthority(authority);
  finishFence.resolve();
  await rejection;
  await assert.rejects(authorizeManagedEffect(authority, request()), /retired/);
  assert.equal(fenceCalls, 1, 'retirement cannot start another host renewal');
});

test('activity is checked before and after the awaited host fence', async () => {
  let active = false;
  let calls = 0;
  const { authority } = fixture({
    isActive: () => active,
    fence: async () => { calls += 1; active = false; },
  });
  await assert.rejects(authorizeManagedEffect(authority, request()), /active/);
  assert.equal(calls, 0);
  active = true;
  await assert.rejects(authorizeManagedEffect(authority, request()), /retired|active/);
  assert.equal(calls, 1);
});

test('each successful internal dispatch obtains a fresh host check', async () => {
  let current = true;
  const expected = new Error('synthetic current-credential rejection');
  let calls = 0;
  const { authority } = fixture({ fence: async () => {
    calls += 1; if (!current) throw expected;
  } });
  await authorizeManagedEffect(authority, request('e2b.sandbox.observe'));
  current = false;
  await assert.rejects(authorizeManagedEffect(authority, request()), (error) => error === expected);
  assert.equal(calls, 2, 'a prior observation is not a reusable kill authorization');
});

test('binding data is detached while concurrent authorities remain independent', async () => {
  const original = binding();
  const first = fixture({ binding: original });
  const second = fixture({ resourceRef: 'e2b-sandbox:fixture-two' });
  original.tenant_id = 'replaced_tenant';
  retireManagedEffectAuthority(second.authority);
  await authorizeManagedEffect(first.authority, request());
  assert.deepEqual(first.calls[0].binding, binding());
  assert.equal(Object.isFrozen(first.calls[0].binding), true);
  await assert.rejects(authorizeManagedEffect(second.authority, request('e2b.sandbox.kill', 'e2b-sandbox:fixture-two')));
  assert.equal(second.calls.length, 0);
});

test('final synchronous dispatch check rejects retirement queued after the awaited fence', async () => {
  const { authority, calls } = fixture();
  const events = [];
  const authorized = authorizeManagedEffect(authority, request());
  queueMicrotask(() => {
    retireManagedEffectAuthority(authority);
    events.push('retired');
  });
  await authorized;
  events.push('parent-continuation');
  let dispatched = false;
  assert.throws(() => {
    assertManagedEffectAuthorityCurrent(authority, request());
    dispatched = true;
  }, /retired/);
  assert.deepEqual(events, ['retired', 'parent-continuation']);
  assert.equal(dispatched, false, 'a completed async fence is not a retained dispatch permit');
  assert.equal(calls.length, 1);
});

test('synchronous dispatch check preserves brand, method, target and activity bounds', () => {
  let active = true;
  const { authority, calls } = fixture({
    method: 'verifyDestroyed', isActive: () => active,
  });
  const observe = request('e2b.sandbox.observe');
  assert.equal(assertManagedEffectAuthorityCurrent(authority, observe), true);
  assert.throws(() => assertManagedEffectAuthorityCurrent({}, observe));
  assert.throws(() => assertManagedEffectAuthorityCurrent(authority, request()));
  assert.throws(() => assertManagedEffectAuthorityCurrent(authority,
    request('e2b.sandbox.observe', 'e2b-sandbox:fixture-two')));
  active = false;
  assert.throws(() => assertManagedEffectAuthorityCurrent(authority, observe));
  assert.equal(calls.length, 0, 'the final liveness check does not replace the async host fence');
});
