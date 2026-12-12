// Test data and synthetic effects only. All runtime factories come from the
// supplied bundle namespace; this helper must not import checkout source.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const NOW = '2026-09-05T12:00:00.000Z';
const canonical = (value) => value === null || typeof value !== 'object' ? value
  : Array.isArray(value) ? value.map(canonical)
    : Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
const hash = (value) => `sha256:${createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')}`;
const schema = { type: 'object', additionalProperties: false, required: ['answer'],
  properties: { answer: { type: 'string', maxLength: 100 } } };
const scopes = ['audit:read', 'invocations:read', 'invocations:write', 'invocations:cancel',
  'worker:execution:claim', 'worker:execution:write', 'worker:cleanup:claim',
  'worker:cleanup:write', 'worker:recovery:claim', 'worker:recovery:write'];

export async function createBundledManagedFixture(api) {
  let now = NOW; let sequence = 0;
  const clock = () => new Date(now);
  const capsule = api.createSavepointCapsule({
    created_at: NOW, expires_at: '2026-09-05T12:10:00.000Z',
    parent: { agent_id: 'parent:test', session_id: 'session:test', state_hash: hash('state'),
      lineage_ref: 'lineage:test', lineage_hash: hash('lineage') },
    agent_configuration: { model_version_hash: hash('model'), system_instruction_hash: hash('system'), tool_manifest_hash: hash('tools') },
    checkpoint: { goal_ref: 'goal:test', goal_hash: hash('goal'), task_graph_ref: 'graph:test', task_graph_hash: hash('graph') },
    memory_roots: [], workspace: { snapshot_ref: 'workspace:test', digest: hash('workspace') },
    governance: { policy_ref: 'policy:test', policy_version: 'v1', policy_hash: hash('policy'),
      mandate_ref: 'mandate:test', mandate_version: 'v1', mandate_hash: hash('mandate'),
      budget_policy_ref: 'budget:test', budget_version: 'v1', budget_hash: hash('budget'), epoch: 'epoch:test' },
    receipt_chain_head: hash('chain'),
    proposed_interaction: { mcp_server_ref: 'server:test', mcp_server_origin: 'https://mcp.example.invalid/',
      mcp_method: 'tools/call', tool_name: 'example_tool', effective_arguments_hash: hash({ value: 1 }), target_ref: 'target:test' },
    execution_authorization: { ref: 'authorization:test', hash: hash('authorization') },
    allowed_commit_types: ['TYPED_RESULT'], authorized_result_schema_hash: hash(schema), runtime_snapshot: { mode: 'none' },
  });
  const created = []; const destroyed = []; const methods = []; const cleanupHashes = new Set();
  class SyntheticProvider extends api.RiskForkProvider {
    constructor() { super({ id: 'bundle-test-provider', capabilities: {
      supports_filesystem_snapshot: true, supports_network_policy: true, supports_verified_destruction: true,
      supports_hard_ttl: true, child_credentials_mode: 'prohibited', isolation_class: 'local_test_fixture_only',
      adapter_implementation: 'bundled_test_fixture', mock_conformance: 'local_unit_test',
    } }); }
    async createSavepoint() { created.push('savepoint'); return { savepoint_ref: 'savepoint:test', savepoint_hash: hash('savepoint') }; }
    async createFork() { created.push('fork'); return { fork_ref: 'fork:test', fork_hash: hash('fork') }; }
    async getForkStatus() { return { status: 'ready' }; }
    async executeInFork() { return { status: 'completed', taint_status: 'TAINTED', authority_granted: false,
      result_hash: hash('result'), commit_candidate: { type: 'TYPED_RESULT', payload: { answer: 'bounded' }, payload_schema: schema } }; }
    async destroyFork(input) { assert.equal(input.fork_ref, 'fork:test'); destroyed.push('fork'); }
    async destroySavepoint(input) { assert.equal(input.savepoint_ref, 'savepoint:test'); destroyed.push('savepoint'); }
    async verifyDestroyed(input) { return this.verify(input, 'fork'); }
    async verifySavepointDestroyed(input) { return this.verify(input, 'savepoint'); }
    verify(input, kind) {
      const evidence = api.createCleanupVerificationEvidence(input.cleanup_request, {
        status: destroyed.includes(kind) ? 'verified' : 'failed', observed_at: now,
        evidence_ref: 'synthetic:absence', observation_hash: hash(input),
      });
      cleanupHashes.add(evidence.evidence_hash); return evidence;
    }
  }
  const provider = new SyntheticProvider();
  const tenant = { tenant_id: 'tenant_alpha', status: 'active', daily_budget_micros: 1_000_000,
    max_invocation_cost_micros: 500_000, max_concurrent_invocations: 4 };
  const tokens = ['a', 'b', 'c', 'd'].map((letter) => `rf_local_fixture_${letter.repeat(32)}`);
  const credentials = tokens.map((token, index) => ({ schema: api.MANAGED_API_KEY_SCHEMA,
    key_id: `key_${index}`, tenant_id: index === 1 ? 'tenant_other' : tenant.tenant_id,
    key_hash: api.hashManagedApiKey(token), scopes: index === 3 ? ['worker:recovery:claim', 'worker:recovery:write'] : scopes,
    not_before: '2026-09-05T00:00:00.000Z', expires_at: '2026-09-06T00:00:00.000Z', revoked_at: null,
  }));
  const store = new api.MemoryManagedServiceStore({ tenants: [tenant, { ...tenant, tenant_id: 'tenant_other' }], credentials });
  const authenticator = api.createManagedAuthenticator({ store, clock });
  const principals = await Promise.all(tokens.map((token, index) => authenticator.authenticate(`Bearer ${token}`,
    index === 3 ? 'worker:recovery:claim' : 'invocations:write')));
  const registration = { provider, enabled: true, adapter_digest: hash('synthetic adapter'), qualification_class: 'local_test',
    qualification_receipt_hash: hash('synthetic qualification'), tenant_ids: [tenant.tenant_id],
    verify_resource_binding: ({ resources }) => (resources.savepoint_ref === null || resources.savepoint_ref === 'savepoint:test')
      && (resources.fork_ref === null || resources.fork_ref === 'fork:test'),
    verify_cleanup_evidence: ({ evidence }) => cleanupHashes.has(evidence.evidence_hash),
    verify_recovery_absence: () => false,
  };
  const registry = api.createManagedProviderRegistry([registration]);
  const config = api.createManagedServiceConfig({ enabled: true, environment: 'local_test' });
  const planeOptions = { config, store, providerRegistry: registry, requirePrincipal: authenticator.requirePrincipal,
    clock, invocationRef: () => `rfi_${++sequence}`, requestNonce: () => `nonce_${++sequence}` };
  const controlPlane = api.createManagedRiskForkControlPlane(planeOptions);
  const request = { idempotency_key: 'bundle-idempotency-0001', provider_id: provider.id,
    operation: { kind: 'mcp_tool_call', tool_name: 'example_tool', arguments: { value: 1 } }, estimated_cost_micros: 100_000 };
  const { invocation } = await controlPlane.admitInvocation(principals[0], request);
  const options = { controlPlane, providerRegistry: registry,
    executionPrincipal: principals[0], cleanupPrincipal: principals[2], recoveryPrincipal: principals[3],
    workerId: 'worker:bundle', leaseMs: 10_000, clock,
    loadPrepareInput: (admitted) => ({ risk_input: { mcp_phase: 'tools/call',
      mcp_server_ref: capsule.proposed_interaction.mcp_server_ref, mcp_server_origin: capsule.proposed_interaction.mcp_server_origin,
      mcp_server_trust: 'reachable', tool_name: 'example_tool', capabilities: { filesystem_write: true } },
    capsule, savepoint_input: {}, operation: admitted.operation, effective_arguments: { value: 1 }, expected_commit_type: 'TYPED_RESULT',
    commit_policy: { typed_result_schema_hash: capsule.authorized_result_schema_hash }, network_policy: { mode: 'blocked' }, max_execution_ms: 1_000 }),
    invokeProvider: async ({ provider: bound, method, input, context, effectFence }) => {
      assert.equal(context.provider_recovery_key, invocation.provider_recovery_key);
      assert.equal(Object.hasOwn(context, 'principal'), false); assert.equal(Object.hasOwn(context, 'lease_token'), false);
      const state = await controlPlane.getInvocation(principals[0], invocation.invocation_ref);
      if (method === 'createFork') assert.equal(state.savepoint_ref, 'savepoint:test');
      if (method === 'executeInFork') assert.equal(state.state, 'running');
      const fresh = await effectFence();
      await assert.rejects(effectFence(), { code: 'WORKER_BROKER_FENCE_INVALID' });
      methods.push(method); return bound[method](input, fresh);
    },
    lookupResources: ({ provider: descriptor }) => {
      assert.equal(Object.getPrototypeOf(descriptor), null);
      assert.deepEqual(Object.keys(descriptor).sort(), ['capabilities', 'id']);
      assert.equal(Object.isFrozen(descriptor), true); assert.equal(Object.isFrozen(descriptor.capabilities), true);
      for (const method of api.REQUIRED_PROVIDER_METHODS) assert.equal(descriptor[method], undefined);
      return { savepoint_ref: 'savepoint:test', fork_ref: null, absent_resource_kinds: ['fork'] };
    }, measureCostMicros: () => 0,
  };
  return { provider, registration, registry, config, planeOptions, store, authenticator, principals, controlPlane,
    request, invocation, options, created, destroyed, methods, setNow(value) { now = value; } };
}

export const managedRuntimeCases = {
  async 'bundled durable direct budget recorder is opt-in and preserves original 429'(api) {
    const packets = [];
    const tenant = { tenant_id: 'tenant_recorder', status: 'active', daily_budget_micros: 1_000_000,
      max_invocation_cost_micros: 100, max_concurrent_invocations: 4 };
    const token = 'rf_recorder_fixture_' + 'x'.repeat(32);
    const credentials = [{ schema: api.MANAGED_API_KEY_SCHEMA, key_id: 'key_recorder', tenant_id: tenant.tenant_id,
      key_hash: api.hashManagedApiKey(token), scopes: ['invocations:write'], not_before: NOW,
      expires_at: '2026-09-06T00:00:00.000Z', revoked_at: null }];
    const store = new api.MemoryManagedServiceStore({ tenants: [tenant], credentials,
      recordBudgetDenial: async (packet, { signal }) => {
        assert.equal(signal.aborted, false); packets.push(packet);
        return { event_ref: packet.event_ref, persisted: true };
      } });
    const auth = api.createManagedAuthenticator({ store, clock: () => new Date(NOW) });
    const principal = await auth.authenticate(`Bearer ${token}`, 'invocations:write');
    const provider = new api.RiskForkProvider({ id: 'recorder-provider', capabilities: {
      supports_filesystem_snapshot: true, supports_network_policy: true, supports_verified_destruction: true,
      supports_hard_ttl: true, child_credentials_mode: 'prohibited', isolation_class: 'local_test_fixture_only',
      adapter_implementation: 'bundled_recorder_fixture', mock_conformance: 'local_unit_test',
    } });
    const registry = api.createManagedProviderRegistry([{ provider, enabled: true,
      adapter_digest: hash('recorder adapter'), qualification_class: 'local_test',
      qualification_receipt_hash: hash('recorder qualification'), tenant_ids: [tenant.tenant_id],
      verify_resource_binding: () => true, verify_cleanup_evidence: () => true, verify_recovery_absence: () => true }]);
    const plane = api.createManagedRiskForkControlPlane({ store, providerRegistry: registry,
      config: api.createManagedServiceConfig({ enabled: true, environment: 'local_test' }),
      requirePrincipal: auth.requirePrincipal, clock: () => new Date(NOW),
      invocationRef: () => 'rfi_recorder', requestNonce: () => 'nonce_recorder' });
    await assert.rejects(plane.admitInvocation(principal, {
      idempotency_key: 'recorder-budget-denial-0001', provider_id: provider.id,
      operation: { kind: 'mcp_tool_call', tool_name: 'example_tool', arguments: {} }, estimated_cost_micros: 101,
    }), (error) => error.code === 'INVOCATION_BUDGET_EXCEEDED' && error.status === 429);
    await store.flushBudgetDenials();
    assert.equal(packets.length, 1); assert.equal(packets[0].event, 'invocation_budget_denied');
    assert.equal(packets[0].route_class, 'admission'); assert.equal(packets[0].status, 429);
    assert.equal(Object.isFrozen(packets[0]), true); assert.equal(store.budgetDenialHealth().recorded, 1);
    assert.equal(await store.getInvocation(tenant.tenant_id, 'rfi_recorder'), null);
    assert.equal(api.MANAGED_SERVICE_PRODUCTION_QUALIFIED, false);
  },
  async 'bundled factories retain shared brands and production default-off'(api) {
    assert.equal(api.MANAGED_SERVICE_PRODUCTION_QUALIFIED, false);
    assert.equal(api.HOSTED_MCP_BUNDLE_METADATA.managed_postgres_qualified, false);
    assert.equal(api.HOSTED_MCP_BUNDLE_METADATA.e2b_live_qualified, false);
    assert.equal(api.createManagedServiceConfig().enabled, false);
    assert.throws(() => api.createManagedServiceConfig({ enabled: true, environment: 'production' }),
      { code: 'MANAGED_SERVICE_PRODUCTION_NOT_QUALIFIED' });
    const f = await createBundledManagedFixture(api);
    assert.throws(() => api.createManagedRiskForkControlPlane({ ...f.planeOptions, config: { ...f.config } }), /must be created/);
    assert.throws(() => api.createManagedRiskForkControlPlane({ ...f.planeOptions, requirePrincipal: async (value) => value }), /requirePrincipal must come from/);
    assert.throws(() => api.createManagedProviderRegistry([{ ...f.registration, qualification_class: 'production' }]), /qualification_class/);
    const disabled = api.createManagedRiskForkControlPlane({ ...f.planeOptions, config: api.createManagedServiceConfig() });
    await assert.rejects(disabled.admitInvocation(f.principals[0], f.request), { code: 'MANAGED_SERVICE_DISABLED' });
    assert.throws(() => api.createManagedRiskForkWorker({ ...f.options, controlPlane: disabled }), { code: 'WORKER_NOT_QUALIFIED' });
    assert.deepEqual(f.created, []);
  },
  async 'bundled worker journals, executes once and verifies cleanup before import'(api) {
    const f = await createBundledManagedFixture(api);
    const rows = new Map();
    const store = {
      async insert(record, max) {
        if (rows.has(record.attempt_ref)) return false;
        assert.ok(rows.size < max);
        rows.set(record.attempt_ref, { record, acknowledged: false }); return true;
      },
      async get(namespace, ref) { const row = rows.get(ref); assert.equal(row?.record.namespace, namespace); return row; },
      async acknowledge(namespace, ref) {
        const row = rows.get(ref); assert.equal(row?.record.namespace, namespace); row.acknowledged = true; return true;
      },
      async listPending(namespace, limit) {
        return [...rows].filter(([, row]) => row.record.namespace === namespace && !row.acknowledged)
          .slice(0, limit).map(([ref]) => ref);
      },
    };
    const journal = api.createManagedWorkerDeliveryJournal({ store, encryptionKey: Buffer.alloc(32, 7),
      keyId: 'synthetic:key', namespace: 'bundle:journal', workerId: f.options.workerId,
      controlPlane: f.controlPlane, executionPrincipal: f.principals[0],
      cleanupPrincipal: f.principals[2], recoveryPrincipal: f.principals[3] });
    assert.throws(() => api.createManagedRiskForkWorker({ ...f.options, deliveryJournal: { ...journal } }), /factory-bound/);
    const worker = api.createManagedRiskForkWorker({ ...f.options, deliveryJournal: journal });
    try {
      const pending = worker.execute(f.invocation.invocation_ref);
      assert.equal(worker.execute(f.invocation.invocation_ref), pending);
      const result = await pending;
      assert.equal(result.invocation.state, 'completed'); assert.equal(result.production_qualified, false);
      assert.equal(result.prepared.mode, 'prepared_for_clean_commit'); assert.equal(result.prepared.authority_granted, false);
      assert.deepEqual(f.created, ['savepoint', 'fork']); assert.deepEqual(f.destroyed, ['fork', 'savepoint']);
      assert.equal(f.methods.filter((method) => method === 'executeInFork').length, 1);
      assert.equal(rows.size, 4, 'execution and cleanup claims plus two resource journal records');
      assert.deepEqual(await journal.listPending(), []);
      for (const [ref, row] of rows) {
        assert.deepEqual(Object.keys(row.record).sort(), ['attempt_ref', 'ciphertext', 'iv', 'key_id', 'namespace', 'schema', 'tag']);
        const replay = await journal.resumeDelivery(ref);
        assert.equal(replay.delivery_acknowledged, true); assert.equal(replay.original_operation_resumed, false);
      }
      assert.equal(f.methods.filter((method) => method === 'executeInFork').length, 1, 'delivery replay does not resume provider execution');
      await assert.rejects(result.controller.commit(structuredClone(result.prepared)), { code: 'RISK_FORK_PREPARED_PROVENANCE_INVALID' });
    } finally { worker.close(); journal.close(); }
  },
  async 'bundled broker rejects missing fence and substituted inputs before effects'(api) {
    for (const substitute of [false, true]) {
      const f = await createBundledManagedFixture(api); let entered = 0;
      const worker = api.createManagedRiskForkWorker({ ...f.options, invokeProvider: async (packet) => {
        entered += 1; if (substitute) await packet.effectFence();
        return packet.provider[packet.method](substitute ? { ...packet.input, injected: true } : packet.input);
      } });
      try {
        await assert.rejects(worker.execute(f.invocation.invocation_ref), { code: 'WORKER_PREPARATION_FAILED' });
        assert.equal(entered, 1); assert.deepEqual(f.created, []); assert.deepEqual(f.destroyed, []);
      } finally { worker.close(); }
    }
  },
  async 'bundled restart recovers lost savepoint acknowledgement through disabled historical binding'(api) {
    const f = await createBundledManagedFixture(api); let losses = 0;
    const lost = { ...f.controlPlane, async recordResources(...args) {
      await f.controlPlane.recordResources(...args); losses += 1; throw new Error('synthetic lost acknowledgement');
    } };
    const failed = api.createManagedRiskForkWorker({ ...f.options, controlPlane: lost });
    try { await assert.rejects(failed.execute(f.invocation.invocation_ref), { code: 'WORKER_PREPARATION_FAILED' }); }
    finally { failed.close(); }
    assert.equal(losses, 1); assert.deepEqual(f.created, ['savepoint']); assert.deepEqual(f.destroyed, []);
    f.setNow('2026-09-05T12:00:11.000Z'); await f.controlPlane.sweepExpiredLeases();
    const registry = api.createManagedProviderRegistry([{ ...f.registration, enabled: false }]);
    assert.equal(registry.hasEligibleProvider('tenant_alpha'), false);
    const plane = api.createManagedRiskForkControlPlane({ ...f.planeOptions, providerRegistry: registry });
    const recovery = api.createManagedRiskForkWorker({ ...f.options, controlPlane: plane, providerRegistry: registry });
    try {
      const result = await recovery.recover(f.invocation.invocation_ref);
      assert.equal(result.state, 'failed_closed'); assert.deepEqual(f.created, ['savepoint']);
      assert.deepEqual(f.destroyed, ['savepoint']); assert.equal(f.methods.includes('executeInFork'), false);
    } finally { recovery.close(); }
  },
  async 'bundled tenant, owner, scope and expiry checks retain exact cancellation replay'(api) {
    const f = await createBundledManagedFixture(api);
    const input = { invocation_ref: f.invocation.invocation_ref, idempotency_key: 'cancel-bundle-0000001', reason_hash: hash('cancel') };
    const before = await f.store.getInvocation('tenant_alpha', input.invocation_ref);
    const audit = await f.store.getAuditSnapshot('tenant_alpha', input.invocation_ref);
    for (const [index, code] of [[1, 'INVOCATION_NOT_FOUND'], [2, 'CANCELLATION_OWNER_MISMATCH'], [3, 'AUTHORIZATION_DENIED']]) {
      await assert.rejects(f.controlPlane.requestCancellation(f.principals[index], input), { code });
    }
    await assert.rejects(f.controlPlane.requestCancellation({ ...f.principals[0] }, input), { code: 'AUTHENTICATION_REQUIRED' });
    assert.deepEqual(await f.store.getInvocation('tenant_alpha', input.invocation_ref), before);
    assert.deepEqual(await f.store.getAuditSnapshot('tenant_alpha', input.invocation_ref), audit);
    const canceled = await f.controlPlane.requestCancellation(f.principals[0], input);
    assert.equal(canceled.state, 'failed_closed');
    assert.deepEqual(await f.controlPlane.requestCancellation(f.principals[0], input), canceled);
    await assert.rejects(f.controlPlane.requestCancellation(f.principals[0], { ...input, reason_hash: hash('changed') }), { code: 'CANCELLATION_CONFLICT' });
    f.setNow('2026-09-06T00:00:00.000Z');
    await assert.rejects(f.controlPlane.requestCancellation(f.principals[0], input), { code: 'AUTHENTICATION_FAILED' });
    assert.deepEqual(f.created, []); assert.deepEqual(f.destroyed, []);
  },
};

export async function verifyBundledManagedRuntime(api) {
  for (const check of Object.values(managedRuntimeCases)) await check(api);
  return Object.keys(managedRuntimeCases).length;
}
