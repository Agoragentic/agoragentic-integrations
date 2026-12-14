// Local test provider and synthetic transport. No remote calls.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { RiskForkController } from '../src/controller.mjs';
import {
  createRiskForkHostBoundary,
  createTrustedRiskDescriptor,
  createTrustedRiskDescriptorSource,
} from '../src/host-boundary.mjs';
import { createMcpPortableHandlePreEffectBoundary } from '../src/mcp-portable-handle-boundary.mjs';
import { createCleanupVerificationEvidence, RiskForkProvider } from '../src/provider.mjs';
import { makeCapsule, NOW, LATER } from './helpers.mjs';
import { sha256Ref as hash } from '../src/canonical.mjs';
import {
  createRiskForkMcpChildOperation,
  createRiskForkMcpHostAdapter,
  createRiskForkMcpPhasePlan,
  createTrustedRiskForkMcpPhasePlanSource,
  RISK_FORK_MCP_PHASE_PLAN_REQUEST_SCHEMA,
} from '../src/mcp-host-adapter.mjs';
import {
  createMcpTransportResult,
  createMcpWireResultMetadataEvidence,
  createStaticPromptMatchSchema,
  RISK_FORK_MCP_TRANSPORT_EVIDENCE_SCHEMA,
  verifyMcpTransportResult,
} from '../src/mcp-transport-contract.mjs';
import { scanTaintedValue } from '../src/taint-gate.mjs';

const endpoint = new URL('https://mcp.public-example.net/rpc');
const entry = {
  mcp_server_ref: endpoint.href,
  name: 'example',
  description: 'Static example',
  text: 'Host example text',
};
const expected = {
  description: entry.description,
  messages: [{ role: 'user', content: { type: 'text', text: entry.text } }],
};
const complete = (result) => ({ resultType: 'complete', ...result });
const wireHash = hash(complete(expected));
const requestHash = hash('fixture request');
const catalogHash = hash([entry]);
const phase = 'prompts/get';

function operation(schema = createStaticPromptMatchSchema(requestHash, wireHash, catalogHash)) {
  const plan = {
    schema: RISK_FORK_MCP_PHASE_PLAN_REQUEST_SCHEMA,
    plan_request_id: 'risk-fork-mcp-plan:example',
    mcp_request_hash: requestHash,
    phase,
    mcp_server_ref: endpoint.href,
    mcp_server_origin: endpoint.origin,
    session_binding_hash: hash('session'),
    tool_name: null,
    tool_descriptor_hash: null,
    tool_input_schema: null,
    tool_input_schema_hash: null,
    tool_annotations: null,
    tool_capabilities: null,
    tool_effect_status: null,
    params: { name: entry.name },
    requested_at: '2030-01-01T00:00:00.000Z',
    plan_request_hash: null,
  };
  plan.plan_request_hash = hash(plan);
  return createRiskForkMcpChildOperation(plan, { response_schema: schema });
}

// These synthetic transport measurements only exercise canonical bindings.
function fixture(op, result = expected) {
  const wire = complete(result);
  if (op.phase === 'server/discover') Object.assign(wire, { ttlMs: 0, cacheScope: 'private' });
  return {
    schema: RISK_FORK_MCP_TRANSPORT_EVIDENCE_SCHEMA,
    destination_policy_hash: op.destination_policy.policy_hash,
    requested_url: endpoint.href,
    final_url: endpoint.href,
    redirect_count: 0,
    dns_name: endpoint.hostname,
    cname_chain: [endpoint.hostname],
    resolved_addresses: ['104.18.6.229'],
    selected_address: '104.18.6.229',
    tls_authorized: true,
    tls_server_name: endpoint.hostname,
    http_host: endpoint.host,
    proxy_used: false,
    request_body_hash: hash(op.params),
    response_body_hash: hash({ result: wire }),
    wire_result_hash: hash(wire),
    wire_result_type: 'complete',
    wire_result_metadata: createMcpWireResultMetadataEvidence(wire, op.phase),
    measurements: {
      dns_query_count: 3,
      connection_attempt_count: 1,
      http_request_count: 1,
      retry_count: 0,
      request_body_bytes: 128,
      response_body_bytes: 128,
      elapsed_ms: 1,
      http_status_code: 200,
      tls_protocol: 'TLSv1.3',
      response_content_type: 'application/json',
      response_content_encoding: null,
      decompression_used: false,
      sse_used: false,
      sse_event_count: 0,
      sse_notification_count: 0,
      protocol_metadata_sent: true,
      method_header_sent: true,
      name_header_sent: op.phase === phase,
      parameter_header_count: 0,
      access_header_sent: false,
      cookie_header_sent: false,
      state_header_sent: false,
      response_cookie_received: false,
      response_state_created: false,
      access_challenge_received: false,
    },
  };
}

test('static prompt catalog is pinned and validated before planning', () => {
  let plans = 0;
  const make = (entries, digest = hash(entries)) => createTrustedRiskForkMcpPhasePlanSource(
    () => { plans += 1; },
    { entries, catalog_hash: digest },
  );
  const source = make([entry]);
  assert.ok(Object.isFrozen(source));
  assert.ok(!JSON.stringify(source).includes(entry.text));
  assert.throws(() => make([entry], hash([])), /digest mismatch/);
  assert.throws(() => make([entry, entry]), /Duplicate/);
  assert.throws(() => make([{ ...entry, role: 'assistant' }]));
  assert.throws(() => make([{ ...entry, text: ' ' }]));
  assert.throws(() => make([{ ...entry, text: 'z'.repeat(4097) }]));
  assert.throws(() => make([{ ...entry, mcp_server_ref: 'http://invalid.test/' }]));
  assert.equal(plans, 0);
});

test('only the request, wire result and catalog commitment reaches the typed artifact', () => {
  const op = operation();
  const payload = createMcpTransportResult(op, fixture(op), expected);
  const observed = verifyMcpTransportResult(payload, op);
  const kind = 'agoragentic.risk-fork.mcp-static-prompt-match.v1';
  assert.deepEqual(observed, {
    kind,
    catalog_hash: catalogHash,
    binding: hash({
      kind,
      request_hash: requestHash,
      wire_result_hash: wireHash,
      catalog_hash: catalogHash,
    }),
  });
  const artifact = { payload, payload_schema: op.response_schema };
  for (const value of ['"messages"', entry.text, entry.description]) {
    assert.ok(!JSON.stringify(artifact).includes(value));
  }
  assert.deepEqual(scanTaintedValue(artifact), []);
  assert.throws(() => scanTaintedValue(expected), /cannot carry/);
  assert.throws(() => scanTaintedValue({ properties: { messages: {} } }), /cannot carry/);
  for (const key of ['catalog_hash', 'binding']) {
    const other = structuredClone(payload);
    other.mcp_result[key] = hash('different');
    assert.throws(() => verifyMcpTransportResult(other, op), /expected commitment/);
  }
  const changed = operation(createStaticPromptMatchSchema(requestHash, wireHash, hash([])));
  assert.throws(() => verifyMcpTransportResult(payload, changed), /expected commitment/);
});

test('wire substitution and a different request refuse even with internally consistent evidence', () => {
  const op = operation();
  const other = { ...expected, description: 'A different result' };
  assert.throws(() => createMcpTransportResult(op, fixture(op), other), /wire content mismatch/);
  assert.throws(() => createMcpTransportResult(op, fixture(op, other), other), /pinned request/);
  const wrong = operation(createStaticPromptMatchSchema(hash('other'), wireHash, catalogHash));
  assert.throws(() => createMcpTransportResult(wrong, fixture(wrong), expected), /pinned request/);
  const payload = structuredClone(createMcpTransportResult(op, fixture(op), expected));
  const evidence = fixture(op, other);
  payload.transport_evidence = { ...evidence, evidence_hash: hash({ ...evidence, evidence_hash: null }) };
  payload.mcp_result.binding = createStaticPromptMatchSchema(
    requestHash, evidence.wire_result_hash, catalogHash,
  ).properties.binding.const;
  assert.throws(() => verifyMcpTransportResult(payload, op), /pinned request/);
});

test('absent static policy preserves generic child message refusal', () => {
  const op = operation({ type: 'object' });
  const payload = createMcpTransportResult(op, fixture(op), expected);
  assert.deepEqual(verifyMcpTransportResult(payload, op), expected);
  assert.throws(() => scanTaintedValue(payload), /cannot carry/);
});

const { connectRemoteClient, createMcpEnforcementBoundary } =
  createRequire(import.meta.url)('../../mcp/mcp-server.js');
const clock = () => new Date(NOW);
const discovery = {
  protocol_version: '2026-07-28',
  stateless: true,
  capabilities: { prompts: true, resources: false, tools: false },
};
const discoverySchema = {
  type: 'object', additionalProperties: false,
  required: ['protocol_version', 'stateless', 'capabilities'],
  properties: {
    protocol_version: { type: 'string', maxLength: 20 }, stateless: { type: 'boolean' },
    capabilities: {
      type: 'object', additionalProperties: false, required: ['prompts', 'resources', 'tools'],
      properties: { prompts: { type: 'boolean' }, resources: { type: 'boolean' }, tools: { type: 'boolean' } },
    },
  },
};

class PromptProvider extends RiskForkProvider {
  constructor(scenario) {
    super({
      id: 'static-prompt-test',
      capabilities: {
        supports_filesystem_snapshot: true, supports_network_policy: true,
        supports_egress_allowlist: true, supports_verified_destruction: true,
        supports_hard_ttl: true, supports_max_execution_time: true,
        child_credentials_mode: 'prohibited', isolation_class: 'test_only',
        adapter_implementation: 'test_double', mock_conformance: 'passed',
      },
    });
    this.scenario = scenario;
    this.allocated = [];
    this.destroyed = new Set();
    this.checked = [];
  }

  allocate(kind) {
    const ref = kind + ':' + this.allocated.length;
    this.allocated.push(ref);
    return { [kind + '_ref']: ref, [kind + '_hash']: hash(ref) };
  }

  async createSavepoint() { return this.allocate('savepoint'); }
  async createFork() { return this.allocate('fork'); }
  async getForkStatus({ fork_ref: ref }) {
    return { fork_ref: ref, status: this.destroyed.has(ref) ? 'destroyed' : 'ready' };
  }

  async executeInFork({ operation: op }) {
    const response = structuredClone(op.phase === phase ? expected : discovery);
    if (op.phase === phase && this.scenario === 'changed') {
      response.messages[0].content.text = 'Different text';
    }
    const payload = createMcpTransportResult(op, fixture(op, response), response);
    if (op.phase === phase) this.imported = payload;
    return {
      status: 'completed', taint_status: 'TAINTED', authority_granted: false,
      commit_candidate: { type: 'TYPED_RESULT', payload, payload_schema: op.response_schema },
      result_hash: hash({ operation: op, payload }),
    };
  }

  async collectEvidence(input) { return { fork_ref: input.fork_ref, evidence_hash: hash(input) }; }
  async destroyFork(input) { return this.destroy(input.fork_ref); }
  async destroySavepoint(input) { return this.destroy(input.savepoint_ref); }
  destroy(ref) {
    this.destroyed.add(ref);
    return { status: 'destroy_requested_observed' };
  }

  async verifyDestroyed(input) { return this.verify(input.fork_ref, input); }
  async verifySavepointDestroyed(input) { return this.verify(input.savepoint_ref, input); }
  verify(ref, input) {
    assert.ok(this.destroyed.has(ref));
    this.checked.push(ref);
    return createCleanupVerificationEvidence(input.cleanup_request, {
      status: 'verified', outcome: 'success', evidence_ref: 'test:absence:' + ref,
      observation_hash: hash(ref), observed_at: NOW,
    });
  }
}

function promptFixture(scenario) {
  const provider = new PromptProvider(scenario);
  const controller = new RiskForkController({ provider, mode: 'demonstration', clock });
  const descriptors = new Map();
  const host = createRiskForkHostBoundary({
    controller, clock,
    trusted_descriptor_source: createTrustedRiskDescriptorSource((q) =>
      createTrustedRiskDescriptor(q, descriptors.get(q.descriptor_ref))),
  });
  const entries = [{ ...entry }];
  if (scenario === 'wrong-origin') entries[0].mcp_server_ref = 'https://other.public-example.net/rpc';
  const pin = hash(entries);
  const source = createTrustedRiskForkMcpPhasePlanSource((q, _context, selected) => {
    const ref = 'descriptor:' + q.plan_request_id.split(':').at(-1);
    descriptors.set(ref, {
      mcp_phase: q.phase, raw_method: null, mcp_server_ref: q.mcp_server_ref,
      mcp_server_origin: q.mcp_server_origin, mcp_server_trust: 'reachable',
      mcp_server_attestation: null, tool_name: null,
      tool_annotations: {
        readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
      },
      capabilities: {
        network_access: false, filesystem_read: false, filesystem_write: false,
        credential_access: false, wallet_or_payment: false, deployment: false,
        publication: false, communication: false, database_mutation: false,
        trust_or_reputation_mutation: false, external_side_effect: false,
        unknown_or_unclassified: false,
      },
      prompt_injection_indicators: [],
      owner_policy: {
        minimum_level: 'HIGH', force_risk_fork: true, deny_irreversible: true,
        trusted_server_refs: [], trusted_attestor_refs: [], trusted_attestation_hashes: [],
        trust_registry_version: null, allowed_egress: [q.mcp_server_ref],
      },
    });
    const op = createRiskForkMcpChildOperation(q, {
      response_schema: selected && scenario !== 'wrong-schema' ? selected : discoverySchema,
    });
    const capsule = makeCapsule({
      result_schema: op.response_schema, allowed_commit_types: ['TYPED_RESULT'],
      proposed_interaction: {
        mcp_server_ref: q.mcp_server_ref, mcp_server_origin: new URL(q.mcp_server_origin).href,
        mcp_method: q.phase, raw_method: null, tool_name: null,
        effective_arguments_hash: hash(q.params), target_ref: 'mcp-request:' + q.mcp_request_hash.slice(7),
      },
      execution_authorization: {},
    });
    return createRiskForkMcpPhasePlan(q, {
      descriptor_ref: ref,
      operation_input: {
        capsule, operation: op, effective_arguments: q.params, savepoint_input: {},
        expected_commit_type: 'TYPED_RESULT', expected_binding: {},
        commit_policy: { typed_result_schema_hash: capsule.authorized_result_schema_hash },
        network_policy: { mode: 'allowlist', allowlist: [endpoint.href] },
      },
    });
  }, { entries, catalog_hash: pin });
  entries[0].text = 'Caller mutated its own input';
  const authenticated = [];
  const portable = createMcpPortableHandlePreEffectBoundary({
    clock, registry_for_context: () => assert.fail('No handle in static prompt'),
    contracts: [{
      phase, tool_name: null, tool_descriptor_hash: null,
      mcp_server_origin: endpoint.origin, handle_path: null, binding_path: null,
    }],
    authenticate(q) {
      authenticated.push(q.phase);
      if (scenario === 'expired' && authenticated.length === 3) throw new Error('Fixture expired');
      return {
        tenant_ref: 'tenant:test', principal_ref: hash('test'), expires_at: LATER,
        issuer: 'https://identity.example.invalid/', audience: endpoint.href,
        mcp_server_origin: endpoint.origin,
      };
    },
  });
  const options = {
    clock, trusted_phase_plan_source: source, host_boundary: host,
    portable_handle_boundary: portable, require_portable_handle_boundary: true,
  };
  return { provider, authenticated, options, pin };
}

test('host adapter requires an exact pin and mandatory admission for the factory policy', () => {
  const { options, provider } = promptFixture('match');
  const make = createRiskForkMcpHostAdapter;
  assert.throws(() => make(options), /host pin/);
  assert.throws(() => make({ ...options, static_prompt_catalog_hash: hash([]) }), /host pin/);
  const pinned = { ...options, static_prompt_catalog_hash: catalogHash };
  assert.throws(() => make({ ...pinned, synthetic_demo_mode: true }), /mandatory admission/);
  assert.throws(() => make({ ...pinned, require_portable_handle_boundary: false }), /mandatory admission/);
  assert.throws(() => make({ ...pinned, trusted_phase_plan_source: { ...options.trusted_phase_plan_source } }));
  assert.deepEqual(provider.allocated, []);
});

for (const scenario of ['match', 'changed', 'wrong-name', 'wrong-origin', 'wrong-schema', 'arguments', 'expired']) {
  test('static prompt through the host adapter and controller: ' + scenario, async () => {
    const { provider, options, authenticated, pin } = promptFixture(scenario);
    const adapter = createRiskForkMcpHostAdapter({ ...options, static_prompt_catalog_hash: pin });
    const client = await connectRemoteClient({
      remoteUrl: endpoint.href, enforcementBoundary: createMcpEnforcementBoundary(adapter),
    });
    try {
      const params = { name: scenario === 'wrong-name' ? 'another' : entry.name };
      if (scenario === 'arguments') params.arguments = { example: 'unsupported' };
      if (scenario === 'match') {
        const actual = await client.getPrompt(params);
        assert.deepEqual(actual, expected);
        assert.ok(Object.isFrozen(actual));
        assert.ok(!Object.hasOwn(provider.imported.mcp_result, 'messages'));
        assert.equal(provider.imported.mcp_result.catalog_hash, catalogHash);
      } else {
        const code = {
          changed: 'RISK_FORK_MCP_PRE_EFFECT_REJECTED',
          expired: 'RISK_FORK_MCP_PORTABLE_HANDLE_AUTHENTICATION_REQUIRED',
        }[scenario] ?? 'RISK_FORK_MCP_PLAN_BINDING_MISMATCH';
        await assert.rejects(client.getPrompt(params), { code });
        assert.equal(provider.imported, undefined);
      }
      const dispatched = scenario === 'match' || scenario === 'changed';
      assert.deepEqual(authenticated, dispatched || scenario === 'expired'
        ? ['server/discover', phase, phase]
        : ['server/discover']);
      assert.equal(provider.allocated.length, dispatched ? 4 : 2);
      assert.deepEqual([...provider.checked].sort(), [...provider.allocated].sort());
    } finally {
      await client.close();
    }
  });
}
