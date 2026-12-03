import assert from 'node:assert/strict';
import test from 'node:test';
import { createManagedRiskForkWorker } from '../src/worker.mjs';
import { createCleanupVerificationEvidence } from '../../src/provider.mjs';
import { sha256Ref } from '../../src/canonical.mjs';
import { makeCapsule } from '../../test/helpers.mjs';
import { createFixture, invocationRequest, TestProvider } from './helpers.mjs';

const NOW = '2026-09-05T12:00:00.000Z';
const ABSENCE = 'agoragentic.risk-fork.recovery-absence-evidence.v1';

class TrackedProvider extends TestProvider {
  constructor() { super(); this.created = []; this.destroyed = []; this.destroyedRefs = new Set(); this.observedAt = NOW; }
  async createSavepoint() { this.created.push('savepoint'); return { savepoint_ref: 'savepoint:test', savepoint_hash: sha256Ref('savepoint') }; }
  async createFork() { this.created.push('fork'); return { fork_ref: 'fork:test', fork_hash: sha256Ref('fork') }; }
  async destroyFork(input) { this.destroyed.push('fork'); this.destroyedRefs.add(input.fork_ref); }
  async destroySavepoint(input) { this.destroyed.push('savepoint'); this.destroyedRefs.add(input.savepoint_ref); }
  async verifyDestroyed(input) { return this.verifyCleanup(input); }
  async verifySavepointDestroyed(input) { return this.verifyCleanup(input); }
  verifyCleanup(input) {
    const ref = input.fork_ref ?? input.savepoint_ref; const verified = this.destroyedRefs.has(ref);
    return createCleanupVerificationEvidence(input.cleanup_request, { status: verified ? 'verified' : 'failed', outcome: verified ? 'success' : 'failure', observed_at: NOW, evidence_ref: 'fixture:absence', observation_hash: sha256Ref(input) });
  }
}

async function fixture({ lookupResources, invokeProvider } = {}) {
  const provider = new TrackedProvider();
  const current = await createFixture({ provider, verifyResourceBinding: () => true, verifyCleanupEvidence: () => true, verifyRecoveryAbsence: () => true });
  const { invocation: admitted } = await current.controlPlane.admitInvocation(current.principal, invocationRequest({ operation: { kind: 'mcp_tool_call', tool_name: 'example_tool', arguments: { value: 1 } } }));
  const capsule = makeCapsule({ created_at: NOW, expires_at: '2026-09-05T12:10:00.000Z', allowed_commit_types: ['TYPED_RESULT'] });
  const methods = [];
  const options = {
    controlPlane: current.controlPlane, providerRegistry: current.providerRegistry,
    executionPrincipal: current.principal, cleanupPrincipal: current.sameTenantPrincipal, recoveryPrincipal: current.recoveryPrincipal,
    workerId: 'worker:lookup-boundary', leaseMs: 10_000, clock: () => new Date(provider.observedAt),
    loadPrepareInput: (invocation) => ({ risk_input: { mcp_phase: 'tools/call', mcp_server_ref: capsule.proposed_interaction.mcp_server_ref, mcp_server_origin: capsule.proposed_interaction.mcp_server_origin, mcp_server_trust: 'reachable', tool_name: 'example_tool', capabilities: { filesystem_write: true } }, capsule, savepoint_input: {}, operation: invocation.operation, effective_arguments: { value: 1 }, expected_commit_type: 'TYPED_RESULT', commit_policy: { typed_result_schema_hash: capsule.authorized_result_schema_hash }, network_policy: { mode: 'blocked' }, max_execution_ms: 1_000 }),
    invokeProvider: invokeProvider ?? (async ({ provider: bound, method, input, effectFence }) => { methods.push(method); return bound[method](input, await effectFence()); }),
    lookupResources: lookupResources ?? (() => ({ savepoint_ref: 'savepoint:test', fork_ref: 'fork:test', absent_resource_kinds: [] })), measureCostMicros: () => 0,
  };
  return { ...current, admitted, methods, options, provider, worker: createManagedRiskForkWorker(options), expire() { current.setNow('2026-09-05T12:00:11.000Z'); provider.observedAt = '2026-09-05T12:00:11.000Z'; return current.controlPlane.sweepExpiredLeases(); } };
}

async function savepointAckLossWorker(current) {
  let losses = 0;
  const controlPlane = Object.freeze({ ...current.controlPlane, async recordResources(principal, input) { await current.controlPlane.recordResources(principal, input); losses += 1; throw new Error('acknowledgement lost after commit'); } });
  return { worker: createManagedRiskForkWorker({ ...current.options, controlPlane }), losses: () => losses };
}

function assertLookupDescriptor(provider) {
  assert.equal(provider.id, 'local-test-provider'); assert.equal(Object.getPrototypeOf(provider), null);
  assert.deepEqual(Object.keys(provider).sort(), ['capabilities', 'id']); assert.equal(Object.isFrozen(provider), true); assert.equal(Object.isFrozen(provider.capabilities), true);
  for (const method of ['createSavepoint', 'createFork', 'getForkStatus', 'executeInFork', 'collectEvidence', 'collectDiff', 'suspendFork', 'destroyFork', 'verifyDestroyed', 'destroySavepoint', 'verifySavepointDestroyed']) assert.equal(typeof provider[method], 'undefined', `${method} must not cross lookup boundary`);
  assert.throws(() => { provider.id = 'mutated'; }, TypeError); assert.throws(() => { provider.capabilities = {}; }, TypeError);
  assert.throws(() => { provider.capabilities.supports_hard_ttl = false; }, TypeError);
  assert.throws(() => { provider.createFork = () => {}; }, TypeError);
}

async function unknownDelivery(current) {
  let calls = 0;
  const failedWorker = createManagedRiskForkWorker({
    ...current.options,
    invokeProvider: () => { calls += 1; throw new Error('synthetic unknown delivery'); },
  });
  try {
    await assert.rejects(failedWorker.execute(current.admitted.invocation_ref), {
      code: 'WORKER_PREPARATION_FAILED',
    });
    assert.equal(calls, 1, 'the unknown-delivery seam must actually execute');
    assert.deepEqual(current.provider.created, []);
    assert.deepEqual(current.provider.destroyed, []);
  } finally { failedWorker.close(); }
  await current.expire();
}

test('recovery lookup receives identity-only data and cleans a known savepoint', async () => {
  let seen; const current = await fixture({ lookupResources: ({ provider }) => { seen = provider; assertLookupDescriptor(provider); assert.deepEqual(current.provider.created, ['savepoint']); assert.deepEqual(current.provider.destroyed, []); return { savepoint_ref: 'savepoint:test', fork_ref: null, absent_resource_kinds: ['fork'] }; } });
  const failed = await savepointAckLossWorker(current); await assert.rejects(failed.worker.execute(current.admitted.invocation_ref), { code: 'WORKER_PREPARATION_FAILED' }); assert.equal(failed.losses(), 1); failed.worker.close(); assert.deepEqual(current.provider.created, ['savepoint']); await current.expire();
  const terminal = await current.worker.recover(current.admitted.invocation_ref); assert.equal(terminal.state, 'failed_closed'); assert.ok(seen); assert.deepEqual(current.provider.destroyed, ['savepoint']); assert.deepEqual(current.methods.filter((method) => method.startsWith('execute')), []);
});

test('memory-store recovery absence succeeds without provider effects', async () => {
  let seen; const current = await fixture({ invokeProvider: async () => { throw new Error('synthetic unknown delivery'); }, lookupResources: ({ provider, invocation }) => { seen = provider; assertLookupDescriptor(provider); assert.deepEqual(current.provider.created, []); return { savepoint_ref: null, fork_ref: null, absent_resource_kinds: ['fork', 'savepoint'], absence_evidence: { schema: ABSENCE, provider_recovery_key: invocation.provider_recovery_key, observed_at: '2026-09-05T12:00:11.000Z', evidence_ref: 'fixture:absence', observation_hash: sha256Ref('both absent') } }; } });
  await unknownDelivery(current);
  const terminal = await current.worker.recover(current.admitted.invocation_ref);
  assert.equal(terminal.state, 'failed_closed');
  assert.ok(seen);
  assert.deepEqual(current.provider.created, []);
  assert.deepEqual(current.provider.destroyed, []);
  current.worker.close();
});

test('authority revoked after lookup prevents recovery completion', async () => {
  let lookedUp = false; const current = await fixture({ invokeProvider: async () => { throw new Error('synthetic unknown delivery'); }, lookupResources: ({ provider }) => { assertLookupDescriptor(provider); lookedUp = true; return { savepoint_ref: null, fork_ref: null, absent_resource_kinds: ['fork', 'savepoint'], absence_evidence: { schema: ABSENCE, provider_recovery_key: current.admitted.provider_recovery_key, observed_at: '2026-09-05T12:00:11.000Z', evidence_ref: 'fixture:absence', observation_hash: sha256Ref('both absent') } }; } });
  await unknownDelivery(current);
  let completions = 0;
  const revoked = Object.freeze({
    ...current.controlPlane,
    async renewLease(...args) {
      if (lookedUp) throw new Error('synthetic post-lookup revocation');
      return current.controlPlane.renewLease(...args);
    },
    async completeRecoveryAbsence(...args) {
      completions += 1;
      return current.controlPlane.completeRecoveryAbsence(...args);
    },
  });
  current.worker.close();
  current.worker = createManagedRiskForkWorker({ ...current.options, controlPlane: revoked });
  await assert.rejects(current.worker.recover(current.admitted.invocation_ref), { code: 'WORKER_FENCE_FAILED' });
  assert.equal(lookedUp, true);
  assert.equal(completions, 0);
  assert.deepEqual(current.provider.created, []);
  assert.deepEqual(current.provider.destroyed, []);
  current.worker.close();
});
