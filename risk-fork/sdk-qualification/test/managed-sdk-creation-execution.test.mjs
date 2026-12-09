import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { E2BRiskForkAdapter } from '../../src/adapters/e2b.mjs';
import { createManagedEffectAuthority, retireManagedEffectAuthority } from '../../src/adapters/e2b-managed-effect-authority.mjs';
import { REQUIRED_PROVIDER_METHODS } from '../../src/provider.mjs';
import { createE2BRuntimeSdkProcessBoundary, getE2BRuntimeSdkWorkerSourceHash,
  isE2BRuntimeSdkProcessSandboxClass } from '../../src/e2b-sdk-process.mjs';
import { createManagedRiskForkWorker } from '../../managed-service/src/worker.mjs';
import { createFixture, invocationRequest } from '../../managed-service/test/helpers.mjs';
import { hash, makeCapsule, closedResultSchema } from '../../test/helpers.mjs';
import { BOOT_EVIDENCE_CLAIMS, createBootEvidenceEnvelope, inspectRuntimeWorkspace } from '../../e2b-template/lib/runtime-contract.mjs';

const enabled = process.env.RISK_FORK_MANAGED_SDK_LAB === '1';
const lab = (name, fn) => test(name, { timeout: 25_000,
  skip: enabled ? false : 'Requires the owned network-none read-only nonroot Linux lab' }, fn);
const root = '/tmp/risk-fork-managed-execution';
const NOW = '2026-09-05T12:00:00.000Z';
const template = 'synthetic-managed-template';
const bootstrapHash = hash('synthetic-bootstrap');
const runnerHash = hash('synthetic-runner');
const sha = (b) => 'sha256:' + createHash('sha256').update(b).digest('hex');
const effects = async () => (await readFile(root + '/effects.jsonl', 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);

// Retain the handle from exclusive creation: rewrites never reopen a path.
// A missing/replaced pathname is rejected; writes stay bound to the original fd.
async function replaceSyntheticState(handle, value) {
  const named = await lstat(root + '/state.json');
  const stat = await handle.stat();
  assert.ok(stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1
    && (stat.mode & 0o777) === 0o600, 'fixture state must retain private regular-file custody');
  assert.ok(named.isFile() && named.dev === stat.dev && named.ino === stat.ino,
    'fixture state pathname must retain original file identity');
  const bytes = Buffer.from(value, 'utf8');
  for (let offset = 0; offset < bytes.length;) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
    assert.ok(bytesWritten > 0, 'fixture state rewrite must make progress');
    offset += bytesWritten;
  }
  await handle.truncate(bytes.length);
}

// Observe unchanged bytes at the real child pipes; never synthesize a permit,
// response or dispatch. Each test process is serial and restores the builtin.
function observeWire(t) {
  const childProcess = createRequire(import.meta.url)('node:child_process');
  const spawn = childProcess.spawn;
  const sent = []; const received = [];
  const wire = { sent, received, onReceive: null };
  const recorder = (output) => {
    let buffer = '';
    return (chunk) => {
      buffer += chunk.toString();
      for (let end; (end = buffer.indexOf('\n')) >= 0;) {
        const frame = JSON.parse(buffer.slice(0, end));
        output.push(frame); buffer = buffer.slice(end + 1);
        if (output === received) wire.onReceive?.(frame);
      }
    };
  };
  childProcess.spawn = (...args) => {
    const child = spawn(...args);
    const record = recorder(sent); const write = child.stdin.write;
    child.stdin.write = function (chunk, ...rest) { record(chunk); return write.call(this, chunk, ...rest); };
    child.stdout.on('data', recorder(received));
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => { childProcess.spawn = spawn; syncBuiltinESMExports(); });
  return wire;
}

// Harness-owned tmpfs teardown only, not Risk Fork cleanup evidence. Never
// follow links; partial exports deliberately remain unresolved during assertions.
async function removeLab() {
  async function writable(directory) {
    await chmod(directory, 0o700);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && !(await lstat(directory + '/' + entry.name)).isSymbolicLink()) {
        await writable(directory + '/' + entry.name);
      }
    }
  }
  await writable(root);
  await rm(root, { recursive: true });
}

async function opened(t, { cancelAfter = null, cancelAtPreflight = null, failStreamRead = false, beforeExecute = null } = {}) {
  assert.equal(process.platform, 'linux'); assert.notEqual(process.getuid(), 0);
  const wire = observeWire(t);
  await mkdir(root, { mode: 0o700 });
  let boundary; let worker; let stateHandle;
  t.after(async () => {
    worker?.close();
    try {
      if (boundary) {
        const closed = await boundary.close();
        assert.equal(closed.sdk_process_terminated, true);
        assert.equal(closed.provider_cleanup_verified, false);
        assert.equal(boundary.metrics().production_qualified, false);
      }
    } finally {
      try { await stateHandle?.close(); }
      finally { await removeLab(); }
    }
  });
  await writeFile(root + '/effects.jsonl', '', { flag: 'wx', mode: 0o600 });
  const boot = createBootEvidenceEnvelope({
    observed_at: NOW, expires_at: '2026-09-05T12:05:00.000Z', boot_nonce: 'synthetic-placeholder-nonce',
    boot_id_hash: hash('synthetic-boot'), entropy_hash: hash('synthetic-entropy'),
    bootstrap_artifact_hash: bootstrapHash, runner_artifact_hash: runnerHash,
    measurements: { environment_key_count: 4, process_count: 2, socket_count: 0, mount_count: 12, credential_path_count: 0 },
    observation_hashes: Object.fromEntries(['environment_keys_hash', 'processes_hash', 'sockets_hash',
      'mounts_hash', 'credential_paths_hash', 'ipv4_probe_hash', 'ipv6_probe_hash'].map((key) => [key, hash(key)])),
    claims: Object.fromEntries(BOOT_EVIDENCE_CLAIMS.map((key) => [key, true])),
  });
  stateHandle = await open(root + '/state.json', 'wx', 0o600);
  const replaceState = (value) => replaceSyntheticState(stateHandle, value);
  await replaceState(JSON.stringify({ boot, now: NOW, bootstrapHash, runnerHash,
    templateHash: hash(template), resultSchema: closedResultSchema(), failStreamRead }));
  const runtimePath = fileURLToPath(new URL('./fixtures/managed-sdk/runtime.mjs', import.meta.url));
  boundary = createE2BRuntimeSdkProcessBoundary({ runtimeArtifactPath: runtimePath,
    runtimeArtifactHash: sha(await readFile(runtimePath)), nodeArtifactHash: sha(await readFile(process.execPath)),
    packageDirectory: fileURLToPath(new URL('./fixtures/managed-execution/e2b/', import.meta.url)).replace(/\/$/, ''),
    workerSourceHash: getE2BRuntimeSdkWorkerSourceHash(), deadlineMs: 5_000, lifetimeMs: 20_000 });
  const binding = await boundary.inspect();
  const { module } = await boundary.load(binding);
  assert.equal(isE2BRuntimeSdkProcessSandboxClass(module.Sandbox), true);
  const source = await mkdtemp(root + '/source-');
  await writeFile(source + '/input.txt', 'bounded synthetic input\n', { flag: 'wx', mode: 0o600 });
  const inspected = await inspectRuntimeWorkspace(source);
  const capsule = makeCapsule({ created_at: NOW, expires_at: '2026-09-05T12:10:00.000Z',
    workspace: { digest: inspected.workspace_digest }, allowed_commit_types: ['TYPED_RESULT'] });
  const adapter = new E2BRiskForkAdapter({ SandboxClass: module.Sandbox, offlineConformance: true,
    managedResourceBindingRequired: true, cleanTemplateId: template, cleanTemplateHash: hash(template),
    cleanTemplateProvenanceHash: hash('synthetic-template-provenance'),
    workspaceExportDirectory: root + '/exports', cleanupJournalDirectory: root + '/journal',
    bootstrapCommand: 'synthetic-bootstrap', runnerCommand: 'synthetic-runner',
    trustedBootstrapArtifactHash: bootstrapHash, trustedRunnerArtifactHash: runnerHash,
    clock: () => new Date(NOW),
    verifyAuthorityFreeSource: async (request) => ({
      schema: 'agoragentic.risk-fork.authority-free-source-attestation.v1', status: 'verified',
      request_hash: request.request_hash, evidence_ref: 'synthetic:authority-free-workspace',
      evidence_hash: hash('synthetic-attestation'), workspace_digest: request.workspace_digest,
      workspace_manifest_hash: request.workspace_manifest_hash,
      trusted_bootstrap_artifact_hash: bootstrapHash, trusted_runner_artifact_hash: runnerHash,
      claims: Object.fromEntries(['authority_free', 'credentials_absent', 'wallet_material_absent',
        'execution_authority_absent', 'workspace_manifest_verified', 'immutable_export_verified',
        'trusted_runtime_artifacts_verified'].map((key) => [key, true])),
    }),
  });
  assert.equal(adapter.capabilities.supports_verified_destruction, false);
  const originalCapabilities = hash(adapter.capabilities);
  // Only the demonstration controller's admission bit is synthetic. Every
  // method, argument and private authority goes to the actual unchanged adapter.
  // This descriptor is never used by a production registration or live host.
  const provider = Object.freeze({ id: adapter.id,
    capabilities: Object.freeze({ ...adapter.capabilities, supports_verified_destruction: true,
      isolation_class: 'local_test_fixture_only', mock_conformance: 'synthetic_serialized_sdk_only' }),
    ...Object.fromEntries(REQUIRED_PROVIDER_METHODS.map((method) => [method, adapter[method].bind(adapter)])),
  });
  const f = await createFixture({ provider, verifyResourceBinding: () => true, verifyCleanupEvidence: () => true });
  const { invocation } = await f.controlPlane.admitInvocation(f.principal,
    invocationRequest({ provider_id: adapter.id,
      operation: { kind: 'mcp_tool_call', tool_name: 'example_tool', arguments: { value: 1 } } }));
  const methods = []; const methodErrors = []; const hookErrors = [];
  let canceled = false;
  const controlPlane = { ...f.controlPlane, async renewLease(...args) {
    const childReached = cancelAtPreflight && wire.received.some((frame) => frame.type === 'effect_preflight'
      && frame.operation === cancelAtPreflight.operation
      && wire.sent.find((request) => request.id === frame.request_id)?.args.managedScope?.method === cancelAtPreflight.method);
    if (!canceled && (childReached || (cancelAfter && (await effects()).some(cancelAfter)))) {
      canceled = true;
      await f.controlPlane.requestCancellation(f.principal, { invocation_ref: invocation.invocation_ref,
        idempotency_key: 'synthetic-cancel-at-sdk-boundary', reason_hash: hash('synthetic cancellation') });
    }
    return f.controlPlane.renewLease(...args);
  } };
  worker = createManagedRiskForkWorker({ controlPlane, providerRegistry: f.providerRegistry,
    executionPrincipal: f.principal, cleanupPrincipal: f.sameTenantPrincipal, recoveryPrincipal: f.recoveryPrincipal,
    workerId: 'worker:serialized-creation', leaseMs: 10_000, clock: () => new Date(NOW),
    loadPrepareInput: (admission) => ({ capsule, savepoint_input: { source_workspace: source },
      risk_input: { mcp_phase: 'tools/call', mcp_server_ref: capsule.proposed_interaction.mcp_server_ref,
        mcp_server_origin: capsule.proposed_interaction.mcp_server_origin, mcp_server_trust: 'reachable',
        tool_name: 'example_tool', capabilities: { filesystem_write: true } },
      operation: admission.operation, effective_arguments: { value: 1 }, expected_commit_type: 'TYPED_RESULT',
      commit_policy: { typed_result_schema_hash: capsule.authorized_result_schema_hash },
      network_policy: { mode: 'blocked' }, max_execution_ms: 5_000 }),
    invokeProvider: async ({ provider: bound, method, input, effectFence }) => {
      methods.push(method); const context = await effectFence();
      if (method === 'executeInFork' && beforeExecute) {
        try { await beforeExecute({ adapter, boundary, wire, input, context, replaceState }); }
        catch (error) { hookErrors.push(error); throw error; }
      }
      try { return await bound[method](input); }
      catch (error) { methodErrors.push({ method, code: error.code, message: error.message }); throw error; }
    },
    lookupResources: ({ context, effectAuthority }) => adapter.lookupManagedResources(context, effectAuthority),
    measureCostMicros: () => 0,
  });
  t.after(() => { assert.equal(hash(adapter.capabilities), originalCapabilities); assert.equal(adapter.qualified, false); });
  return { adapter, boundary, worker, f, invocation, capsule, methods, methodErrors, hookErrors, wire,
    canceled: () => canceled, effects, replaceState };
}

lab('real managed worker reaches savepoint, creation, execution and cleanup through serialized synthetic SDK', async (t) => {
  const x = await opened(t);
  const result = await x.worker.execute(x.invocation.invocation_ref).catch((error) => {
    assert.fail(`${error.message}: ${JSON.stringify(x.methodErrors)}`);
  });
  assert.equal(result.invocation.state, 'completed');
  assert.equal(result.production_qualified, false); assert.equal(result.live_traffic_protected, false);
  assert.deepEqual(x.methods.slice(0, 3), ['createSavepoint', 'createFork', 'executeInFork']);
  const calls = await x.effects();
  assert.equal(calls.filter((e) => e.kind === 'create').length, 1);
  assert.equal(calls.filter((e) => e.kind === 'command' && e.command.startsWith('synthetic-runner')).length, 1);
  assert.equal(calls.filter((e) => e.kind === 'kill').length, 1);
  assert.ok(calls.every((e) => e.pid !== process.pid));
  assert.ok(x.methods.includes('destroySavepoint'));
  const preflights = x.wire.received.filter((frame) => frame.type === 'effect_preflight');
  assert.equal(x.wire.sent.filter((frame) => frame.operation === 'managed_effect_permit').length, preflights.length);
  assert.ok(preflights.length > calls.length, 'stream pulls also need fresh permits');
  for (const operation of ['e2b.sandbox.create', 'e2b.sandbox.write', 'e2b.sandbox.command_run', 'e2b.sandbox.read']) {
    assert.ok(preflights.some((frame) => frame.operation === operation), operation);
  }
  for (const frame of preflights) {
    assert.deepEqual(Object.keys(frame).sort(), ['nonce', 'operation', 'request_id', 'scope_hash', 'sequence', 'target', 'type']);
    const permits = x.wire.sent.filter((item) => item.operation === 'managed_effect_permit'
      && item.args.request_id === frame.request_id && item.args.sequence === frame.sequence
      && item.args.nonce === frame.nonce && item.args.operation === frame.operation && item.args.target === frame.target);
    assert.equal(permits.length, 1, 'exact preflight gets one correlated permit');
    assert.equal(permits[0].args.permit, true);
    assert.deepEqual(Object.keys(permits[0].args).sort(), ['nonce', 'operation', 'permit', 'request_id', 'sequence', 'target']);
    assert.deepEqual(x.wire.received.find((item) => item.id === permits[0].id)?.result, { accepted: true });
  }
  const effectOperations = ['create', 'get_info', 'write_commit', 'file_remove', 'set_timeout', 'command_run', 'read_open', 'read_next'];
  for (const request of x.wire.sent.filter((frame) => effectOperations.includes(frame.operation))) {
    assert.ok(request.args.managedScope, 'every creation/execution RPC is scoped');
    assert.equal(Object.hasOwn(request.args, 'authority'), false);
    assert.equal(Object.hasOwn(request.args, 'binding'), false);
    assert.deepEqual(Object.keys(request.args.managedScope).sort(),
      ['known_sandbox_ids', 'metadata', 'method', 'resource_ref', 'schema', 'sdk_integrity_hash', 'template_id']);
    assert.equal(preflights.filter((frame) => frame.request_id === request.id).length, 1,
      `synthetic single-chunk ${request.operation} dispatch requires its own preflight`);
    const response = x.wire.received.find((frame) => frame.id === request.id);
    assert.ok(response, 'each request has an actual terminal response');
    if (response.error) assert.equal(request.operation, 'read_open', 'only birth-absence reads may fail in the positive route');
  }
});

// The controller does not currently invoke getForkStatus. These tests call the
// actual adapter with the shared private host-authority factory, inside an
// otherwise unchanged real worker lifecycle; they do not claim a status endpoint.
lab('status fixture rewrite refuses a missing state file without creating it', async (t) => {
  const x = await opened(t);
  await rm(root + '/state.json');
  await assert.rejects(x.replaceState('{}'), { code: 'ENOENT' });
  await assert.rejects(lstat(root + '/state.json'), { code: 'ENOENT' });
});

lab('status fixture rewrite refuses a symlink without changing its target', async (t) => {
  const x = await opened(t);
  const target = root + '/state-target.json';
  await writeFile(target, 'unchanged synthetic target', { flag: 'wx', mode: 0o600 });
  await rename(root + '/state.json', root + '/state-original.json');
  await symlink(target, root + '/state.json');
  await assert.rejects(x.replaceState('{}'), /pathname must retain original file identity/);
  assert.equal(await readFile(target, 'utf8'), 'unchanged synthetic target');
});

function statusAuthority(context, ref, overrides = {}) {
  return createManagedEffectAuthority({ binding: context, method: 'getForkStatus', resourceRef: ref,
    fence: async () => {}, isActive: () => true, ...overrides });
}
async function statusSnapshot(adapter, ref) {
  const record = adapter.forks.get(ref);
  return { journal: await adapter.cleanupJournal.get(record.record_id),
    flags: [record.status, record.destroyed_verified, record.destruction_status] };
}
function statusFrames(wire, from) {
  return wire.sent.slice(from).filter((frame) => frame.operation === 'managed_get_info');
}
function assertStatusPermit(wire, request, ref) {
  assert.ok(request, 'status must use the actual managed observation RPC');
  assert.deepEqual(Object.keys(request.args.managedScope).sort(),
    ['known_sandbox_ids', 'metadata', 'resource_ref', 'schema', 'sdk_integrity_hash', 'template_id']);
  assert.equal(request.args.managedScope.known_sandbox_ids[0], request.args.sandboxId);
  assert.equal(request.args.managedScope.resource_ref, ref);
  const preflight = wire.received.find((frame) => frame.type === 'effect_preflight' && frame.request_id === request.id);
  assert.equal(preflight?.operation, 'e2b.sandbox.observe');
  assert.equal(preflight?.target, request.args.managedScope.resource_ref);
  const permits = wire.sent.filter((frame) => frame.operation === 'managed_effect_permit'
    && frame.args.request_id === request.id && frame.args.sequence === preflight.sequence
    && frame.args.nonce === preflight.nonce && frame.args.operation === preflight.operation
    && frame.args.target === preflight.target);
  assert.equal(permits.length, 1); assert.equal(permits[0].args.permit, true);
  assert.deepEqual(wire.received.find((frame) => frame.id === permits[0].id)?.result, { accepted: true });
}

lab('managed status requires exact current authority before observation and cached results', async (t) => {
  let saved; let reached = 0;
  const x = await opened(t, { beforeExecute: async ({ adapter, wire, input, context }) => {
    reached += 1;
    const ref = input.fork_ref; saved = { ref, context };
    const before = await statusSnapshot(adapter, ref); const calls = await effects(); const sent = wire.sent.length;
    const retired = statusAuthority(context, ref); retireManagedEffectAuthority(retired);
    for (const authority of [null, {}, retired,
      statusAuthority(context, ref, { isActive: () => false }),
      statusAuthority(context, ref, { method: 'destroyFork' }),
      statusAuthority(context, ref + '-other'),
      ...['tenant_id', 'invocation_ref', 'provider_binding_hash', 'provider_recovery_key'].map((key) =>
        statusAuthority({ ...context, [key]: 'other' }, ref)),
    ]) {
      await assert.rejects(adapter.getForkStatus({ fork_ref: ref }, context, authority), /authority/);
    }
    assert.deepEqual(await effects(), calls); assert.equal(wire.sent.length, sent);
    assert.deepEqual(await statusSnapshot(adapter, ref), before);
    const status = await adapter.getForkStatus({ fork_ref: ref }, context, statusAuthority(context, ref));
    assert.equal(status.evidence_status, 'verified_present'); assert.equal(status.provider_state, 'running');
    assert.deepEqual((await effects()).slice(calls.length).map((e) => e.kind), ['observe']);
    assert.deepEqual(await statusSnapshot(adapter, ref), before);
    const requests = statusFrames(wire, sent); assert.equal(requests.length, 1);
    assertStatusPermit(wire, requests[0], ref);
  } });
  const result = await x.worker.execute(x.invocation.invocation_ref).catch((error) => {
    assert.deepEqual(x.hookErrors, [], 'status assertion failed inside the positive worker lifecycle');
    throw error;
  });
  assert.equal(result.invocation.state, 'completed');
  assert.equal(reached, 1);
  const before = await statusSnapshot(x.adapter, saved.ref); const calls = await effects(); const sent = x.wire.sent.length;
  for (const authority of [null, {}, statusAuthority(saved.context, saved.ref, { method: 'destroyFork' })]) {
    await assert.rejects(x.adapter.getForkStatus({ fork_ref: saved.ref }, saved.context, authority), /authority/);
  }
  const retired = statusAuthority(saved.context, saved.ref); retireManagedEffectAuthority(retired);
  await assert.rejects(x.adapter.getForkStatus({ fork_ref: saved.ref }, saved.context, retired), /retired/);
  const cached = await x.adapter.getForkStatus({ fork_ref: saved.ref }, saved.context, statusAuthority(saved.context, saved.ref));
  assert.equal(cached.status, 'destroyed'); assert.equal(cached.evidence_status, 'verified');
  assert.deepEqual(await effects(), calls); assert.equal(x.wire.sent.length, sent);
  assert.deepEqual(await statusSnapshot(x.adapter, saved.ref), before);
});

for (const mode of ['not-found', 'malformed', 'failed']) {
  lab(`managed status ${mode} remains unknown without list, cleanup or journal mutation`, async (t) => {
    let reached = 0;
    const x = await opened(t, { beforeExecute: async ({ adapter, wire, input, context, replaceState }) => {
      reached += 1;
      const ref = input.fork_ref; const before = await statusSnapshot(adapter, ref);
      const calls = await effects(); const sent = wire.sent.length;
      const original = await readFile(root + '/state.json', 'utf8');
      await replaceState(JSON.stringify({ ...JSON.parse(original), statusMode: mode }));
      try {
        const status = await adapter.getForkStatus({ fork_ref: ref }, context, statusAuthority(context, ref));
        assert.equal(status.status, 'unknown'); assert.equal(status.evidence_status, 'unknown');
        assert.deepEqual(await statusSnapshot(adapter, ref), before);
        assert.deepEqual((await effects()).slice(calls.length).map((e) => e.kind), ['observe']);
        const requests = statusFrames(wire, sent); assert.equal(requests.length, 1);
        assertStatusPermit(wire, requests[0], ref);
      } finally { await replaceState(original); }
    } });
    // Unknown SDK failures may retire the boundary; never require retry to make
    // this status assertion pass. The outer lifecycle's outcome is separate.
    await x.worker.execute(x.invocation.invocation_ref).catch(() => {});
    assert.deepEqual(x.hookErrors, [], 'status assertions must not be swallowed by outer lifecycle rejection');
    assert.equal(reached, 1);
  });
}

for (const phase of ['preflight', 'response', 'revoked-response']) {
  lab(`managed status rejects authority retirement at actual child ${phase}`, async (t) => {
    let reached = 0; let retired = 0;
    const x = await opened(t, { beforeExecute: async ({ adapter, wire, input, context }) => {
      reached += 1; const ref = input.fork_ref;
      const before = await statusSnapshot(adapter, ref); const calls = await effects(); const sent = wire.sent.length;
      const authority = statusAuthority(context, ref, { fence: async () => {
        if (phase === 'revoked-response' && retired) throw new Error('Synthetic current credential revoked');
      } });
      wire.onReceive = (frame) => {
        const requestId = phase === 'preflight' ? frame.request_id : frame.id;
        if (wire.sent.slice(sent).some((request) => request.id === requestId && request.operation === 'managed_get_info')
          && (phase !== 'preflight' || frame.type === 'effect_preflight')) {
          retired += 1;
          if (phase !== 'revoked-response') retireManagedEffectAuthority(authority);
        }
      };
      try {
        await assert.rejects(adapter.getForkStatus({ fork_ref: ref }, context, authority), /retired|inactive|credential revoked/);
      } finally { wire.onReceive = null; }
      assert.equal(retired, 1);
      assert.deepEqual(await statusSnapshot(adapter, ref), before);
      assert.deepEqual((await effects()).slice(calls.length).map((e) => e.kind), phase !== 'preflight' ? ['observe'] : []);
      const requests = statusFrames(wire, sent); assert.equal(requests.length, 1);
      if (phase !== 'preflight') assertStatusPermit(wire, requests[0], ref);
      else {
        assert.ok(wire.received.some((frame) => frame.type === 'effect_preflight' && frame.request_id === requests[0].id));
        assert.equal(wire.sent.some((frame) => frame.operation === 'managed_effect_permit'
          && frame.args.request_id === requests[0].id), false);
      }
    } });
    await x.worker.execute(x.invocation.invocation_ref).catch(() => {});
    assert.deepEqual(x.hookErrors, [], 'status assertions must not be swallowed by outer lifecycle rejection');
    assert.equal(reached, 1); assert.equal(retired, 1);
  });
}

lab('SDK stream failure after its permit is unknown and retires the process, never not-entered', async (t) => {
  const x = await opened(t, { failStreamRead: true });
  await assert.rejects(x.worker.execute(x.invocation.invocation_ref), { code: 'WORKER_PREPARATION_FAILED' });
  const calls = await x.effects();
  assert.equal(calls.filter((e) => e.kind === 'read-next-failure').length, 1);
  const request = x.wire.sent.find((frame) => frame.operation === 'read_next');
  assert.ok(request);
  const preflight = x.wire.received.find((frame) => frame.type === 'effect_preflight' && frame.request_id === request.id);
  assert.equal(preflight?.operation, 'e2b.sandbox.read');
  assert.ok(x.wire.sent.some((frame) => frame.operation === 'managed_effect_permit'
    && frame.args.request_id === request.id && frame.args.sequence === preflight.sequence && frame.args.permit === true));
  assert.equal(x.wire.received.find((frame) => frame.id === request.id)?.error, 'unknown');
  assert.equal(x.boundary.metrics().effectful_outcomes_unknown, 1);
  assert.equal(x.boundary.metrics().sdk_process_retired, true);
  assert.equal(x.boundary.metrics().requests_rejected_before_sdk, 0);
  assert.equal(calls.some((e) => e.kind.startsWith('kill')), false);
  assert.equal((await x.adapter.cleanupJournal.listPending()).length, 1);
  await assert.rejects(x.worker.execute(x.invocation.invocation_ref));
  assert.deepEqual(await x.effects(), calls, 'an entered unknown read is not replayed');
});

for (const [method, operation, effect] of [
  ['createFork', 'e2b.sandbox.create', (e) => e.kind === 'create'],
  ['executeInFork', 'e2b.sandbox.command_run', (e) => e.kind === 'command' && e.command.startsWith('synthetic-runner')],
]) {
  lab(`cancellation at actual child ${method} preflight denies dispatch after the outer adapter check`, async (t) => {
    const x = await opened(t, { cancelAtPreflight: { method, operation } });
    await assert.rejects(x.worker.execute(x.invocation.invocation_ref), { code: 'WORKER_PREPARATION_FAILED' });
    assert.equal(x.canceled(), true, JSON.stringify(x.methodErrors));
    const frame = x.wire.received.find((entry) => entry.type === 'effect_preflight' && entry.operation === operation
      && x.wire.sent.find((request) => request.id === entry.request_id)?.args.managedScope?.method === method);
    assert.ok(frame, 'the actual SDK child must request authorization');
    assert.equal(x.wire.sent.some((entry) => entry.operation === 'managed_effect_permit'
      && entry.args.request_id === frame.request_id && entry.args.sequence === frame.sequence), false);
    assert.equal((await x.effects()).some(effect), false, 'denied actual child dispatch has no SDK receipt');
    assert.equal((await x.effects()).some((e) => e.kind.startsWith('kill')), false);
    const pending = await x.adapter.cleanupJournal.listPending();
    assert.equal(pending.length, 1, 'retain the unresolved obligation, do not replay or invent absence');
  });
}

for (const [label, predicate] of [
  ['create acknowledgement', (e) => e.kind === 'create'],
  ['runner job write', (e) => e.kind === 'write' && e.path.includes('.job.')],
  ['runner command', (e) => e.kind === 'command' && e.command.startsWith('synthetic-runner')],
]) {
  lab(`current owner cancellation after ${label} denies the next SDK effect without stale cleanup or replay`, async (t) => {
    const x = await opened(t, { cancelAfter: predicate });
    await assert.rejects(x.worker.execute(x.invocation.invocation_ref), { code: 'WORKER_PREPARATION_FAILED' });
    assert.equal(x.canceled(), true, JSON.stringify(x.methodErrors));
    const calls = await x.effects(); const index = calls.findIndex(predicate);
    assert.ok(index >= 0);
    assert.deepEqual(calls.slice(index + 1), [], 'no SDK observation, mutation or compensation after cancellation');
    assert.equal(calls.filter((e) => e.kind === 'create').length, 1);
    const state = await x.f.controlPlane.getInvocation(x.f.principal, x.invocation.invocation_ref);
    const unknownFork = label === 'create acknowledgement';
    assert.equal(state.state, unknownFork ? 'recovery_required' : 'cleanup_pending');
    assert.equal(state.cleanup_requests.length, unknownFork ? 1 : 2);
    assert.equal(state.fork_ref === null, unknownFork);
    assert.equal(state.execution_outcome, 'ambiguous');
    assert.equal(state.actual_cost_micros, x.invocation.estimated_cost_micros);
    await assert.rejects(x.worker.execute(x.invocation.invocation_ref));
    assert.deepEqual(await x.effects(), calls, 'unknown operation is never replayed');
    const pending = await x.adapter.cleanupJournal.listPending();
    assert.equal(pending.length, 1); assert.notEqual(pending[0].sandbox_state, 'verified_absent');
  });
}
