import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { sha256Ref } from '../../src/canonical.mjs';
import { E2BRiskForkAdapter } from '../../src/adapters/e2b.mjs';
import { createImmutableWorkspaceExport, destroyImmutableWorkspaceExport } from '../../src/adapters/e2b-workspace-export.mjs';
import { inspectRuntimeWorkspace } from '../../e2b-template/lib/runtime-contract.mjs';
import { createManagedRiskForkWorker } from '../src/worker.mjs';
import { createManagedProviderRegistry } from '../src/provider-registry.mjs';
import { createManagedRiskForkControlPlane } from '../src/control-plane.mjs';
import { createFixture, invocationRequest, SAME_TENANT_TOKEN, TEST_TOKEN, testLeaseToken } from './helpers.mjs';

const NOW = '2026-09-05T12:00:00.000Z';
const HASH = sha256Ref('managed-recovery-fixture');
const TEMPLATE = 'template:managed-recovery-fixture';

async function removeWritableTree(target) {
  let info;
  try { info = await lstat(target); } catch (error) { if (error?.code === 'ENOENT') return; throw error; }
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await chmod(target, 0o700).catch(() => {});
    for (const entry of await readdir(target)) await removeWritableTree(path.join(target, entry));
  } else {
    await chmod(target, 0o600).catch(() => {});
  }
}

function managedBinding(invocation) {
  return {
    schema: 'agoragentic.risk-fork.e2b-managed-resource-binding.v1',
    tenant_id_hash: sha256Ref({ domain: 'risk-fork/e2b-managed-tenant/v1', value: invocation.tenant_id }),
    invocation_ref_hash: sha256Ref({ domain: 'risk-fork/e2b-managed-invocation/v1', value: invocation.invocation_ref }),
    provider_binding_hash: invocation.provider_binding_hash,
    provider_recovery_key: invocation.provider_recovery_key,
  };
}

function sandboxMetadata(invocation, cleanupRef) {
  const binding = managedBinding(invocation);
  return {
    'agoragentic.risk_fork.schema': 'v2',
    'agoragentic.risk_fork.profile': 'agoragentic.risk-fork.e2b-clean-template.managed.v2',
    'agoragentic.risk_fork.cleanup_ref': cleanupRef,
    'agoragentic.risk_fork.capsule_hash': sha256Ref('capsule'),
    'agoragentic.risk_fork.workspace_manifest_hash': sha256Ref('workspace manifest'),
    'agoragentic.risk_fork.identity_hash': sha256Ref('identity'),
    'agoragentic.risk_fork.network_policy_hash': sha256Ref('network policy'),
    'agoragentic.risk_fork.template_hash': HASH,
    'agoragentic.risk_fork.bootstrap_artifact_hash': HASH,
    'agoragentic.risk_fork.runner_artifact_hash': HASH,
    'agoragentic.risk_fork.tenant_id_hash': binding.tenant_id_hash,
    'agoragentic.risk_fork.invocation_ref_hash': binding.invocation_ref_hash,
    'agoragentic.risk_fork.provider_binding_hash': binding.provider_binding_hash,
    'agoragentic.risk_fork.provider_recovery_key': binding.provider_recovery_key,
  };
}

async function recoveryScenario({
  blockGetInfoCall = 0, noSandbox = false, unknownAllocation = false,
  killAttemptedBeforeRestart = false, duplicateRecord = false, tamperMetadata = false,
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'risk-fork-managed-recovery-'));
  let sandboxPresent = !noSandbox;
  let killCalls = 0;
  let observed = 0;
  let listed = 0;
  let now = NOW;
  const sandboxId = 'sbx_managed_recovery_fixture';
  let metadata;
  let releaseGetInfo;
  let markGetInfoEntered;
  const getInfoEntered = new Promise((resolve) => { markGetInfoEntered = resolve; });
  const getInfoGate = new Promise((resolve) => { releaseGetInfo = resolve; });
  class SyntheticSandbox {
    static async create() { throw new Error('recovery must not allocate a new sandbox'); }
    static async getInfo(id) {
      observed += 1;
      assert.equal(id, sandboxId);
      if (blockGetInfoCall === observed) {
        markGetInfoEntered();
        await getInfoGate;
      }
      if (!sandboxPresent) throw Object.assign(new Error('not found'), { name: 'SandboxNotFoundError' });
      return { sandboxId, templateId: TEMPLATE, metadata: { ...metadata }, state: 'running' };
    }
    static list({ query }) {
      listed += 1;
      assert.equal(query.metadata['agoragentic.risk_fork.cleanup_ref'], metadata['agoragentic.risk_fork.cleanup_ref']);
      let pending = true;
      return {
        get hasNext() { return pending; },
        async nextItems() {
          pending = false;
          return sandboxPresent ? [{ sandboxId, templateId: TEMPLATE, metadata: { ...metadata } }] : [];
        },
        async close() {},
      };
    }
    static async kill(id) {
      killCalls += 1;
      assert.equal(id, sandboxId);
      sandboxPresent = false;
      return { acknowledged: true };
    }
  }

  try {
    const adapterOptions = {
      SandboxClass: SyntheticSandbox,
      offlineConformance: true,
      managedResourceBindingRequired: true,
      verifyAuthorityFreeSource: async () => ({}),
      trustedBootstrapArtifactHash: HASH,
      trustedRunnerArtifactHash: HASH,
      cleanTemplateId: TEMPLATE,
      cleanTemplateHash: HASH,
      cleanTemplateProvenanceHash: HASH,
      workspaceExportDirectory: path.join(root, 'exports'),
      cleanupJournalDirectory: path.join(root, 'journal'),
      clock: () => new Date(now),
    };
    let adapter = new E2BRiskForkAdapter(adapterOptions);
    const fixture = await createFixture({
      provider: adapter,
      now,
      verifyResourceBinding: () => true,
      verifyCleanupEvidence: () => true,
    });
    const { invocation } = await fixture.controlPlane.admitInvocation(fixture.principal, invocationRequest({
      provider_id: adapter.id,
      operation: { kind: 'mcp_tool_call', tool_name: 'managed_recovery', arguments: {} },
    }));

    const binding = managedBinding(invocation);
    const cleanupRef = `e2b_cleanup_ref_${randomUUID()}`;
    const recordId = `e2b_cleanup_${randomUUID()}`;
    const exportId = `e2b_export_${randomUUID()}`;
    metadata = sandboxMetadata(invocation, cleanupRef);
    const writeRow = async ({ rowRecordId = recordId, rowCleanupRef = cleanupRef,
      rowExportId = exportId, rowMetadata = metadata } = {}) => {
      await adapter.cleanupJournal.createIntent({
      record_id: rowRecordId,
      cleanup_ref: rowCleanupRef,
      provider_id: adapter.id,
      template_id_hash: sha256Ref(TEMPLATE),
      metadata_hash: sha256Ref(rowMetadata),
      export_id: rowExportId,
      managed_binding: binding,
      });
      await adapter.cleanupJournal.markExportVerifiedAbsent(rowRecordId);
      await adapter.cleanupJournal.markAllocationRequested(rowRecordId, sha256Ref(rowMetadata), rowMetadata);
      if (!unknownAllocation) await adapter.cleanupJournal.markSandboxAllocated(rowRecordId, sandboxId);
      if (killAttemptedBeforeRestart) await adapter.cleanupJournal.markSandboxKillAttempted(rowRecordId, sandboxId);
    };
    await writeRow();
    if (duplicateRecord) {
      const duplicateCleanupRef = `e2b_cleanup_ref_${randomUUID()}`;
      const duplicateMetadata = sandboxMetadata(invocation, duplicateCleanupRef);
      await writeRow({ rowRecordId: `e2b_cleanup_${randomUUID()}`,
        rowCleanupRef: duplicateCleanupRef, rowExportId: `e2b_export_${randomUUID()}`,
        rowMetadata: duplicateMetadata });
    }
    if (tamperMetadata) {
      const journalPath = path.join(root, 'journal', `${sha256Ref(recordId).slice(7)}.json`);
      const row = JSON.parse(await readFile(journalPath, 'utf8'));
      row.sandbox_metadata['agoragentic.risk_fork.tenant_id_hash'] = sha256Ref('other tenant');
      row.metadata_hash = sha256Ref(row.sandbox_metadata);
      row.record_hash = null;
      row.record_hash = sha256Ref(row);
      await writeFile(journalPath, `${JSON.stringify(row)}\n`);
    }

    const executionPrincipal = await fixture.authenticator.authenticate(`Bearer ${TEST_TOKEN}`, 'worker:execution:claim');
    const cleanupPrincipal = await fixture.authenticator.authenticate(`Bearer ${SAME_TENANT_TOKEN}`, 'worker:cleanup:claim');
    const recoveryPrincipal = fixture.recoveryPrincipal;
    await fixture.controlPlane.claimExecution(executionPrincipal, {
      invocation_ref: invocation.invocation_ref,
      worker_id: 'worker:crashed-before-provider-ack',
      lease_ms: 10_000,
      lease_token: testLeaseToken('managed_recovery_crashed'),
    });

    now = '2026-09-05T12:00:11.000Z';
    fixture.setNow(now);
    await fixture.controlPlane.sweepExpiredLeases();
    // Simulate a new owning process: reopen the durable row with a genuinely
    // fresh adapter, registry facade and control-plane object before recovery.
    adapter = new E2BRiskForkAdapter(adapterOptions);
    const providerRegistry = createManagedProviderRegistry([{
      provider: adapter,
      enabled: true,
      adapter_digest: sha256Ref({ adapter: 'managed_service_test_fixture', version: 1 }),
      qualification_class: 'local_test',
      qualification_receipt_hash: sha256Ref({ fixture: true }),
      tenant_ids: [fixture.tenant.tenant_id, fixture.otherTenant.tenant_id],
      verify_resource_binding: () => true,
      verify_cleanup_evidence: () => true,
      verify_recovery_absence: () => false,
    }]);
    const controlPlane = createManagedRiskForkControlPlane({
      config: fixture.config,
      store: fixture.store,
      providerRegistry,
      requirePrincipal: fixture.authenticator.requirePrincipal,
      clock: () => new Date(now),
    });
    fixture.controlPlane = controlPlane;
    fixture.providerRegistry = providerRegistry;
    const worker = createManagedRiskForkWorker({
      controlPlane,
      providerRegistry,
      executionPrincipal,
      cleanupPrincipal,
      recoveryPrincipal,
      workerId: 'worker:managed-recovery-fixture',
      leaseMs: 10_000,
      clock: () => new Date(now),
      loadPrepareInput: async () => { throw new Error('recovery must not prepare or recreate'); },
      invokeProvider: async ({ provider, method, input, effectFence }) => {
        await effectFence();
        return provider[method](input);
      },
      lookupResources: async ({ context, effectAuthority }) => {
        if (!duplicateRecord && !tamperMetadata) {
          await assert.rejects(adapter.lookupManagedResources({ ...context, tenant_id: 'tenant_other' }, effectAuthority));
          assert.deepEqual({ sandboxPresent, killCalls, observed, listed }, { sandboxPresent, killCalls, observed: 0, listed: 0 },
            'wrong tenant binding is refused before provider observation');
        }
        const recovered = await adapter.lookupManagedResources(context, effectAuthority);
        if (recovered.fork_ref) {
          const observedBeforeExecutionProbe = observed;
          await assert.rejects(adapter.getForkStatus({ fork_ref: recovered.fork_ref }, context), /Unknown E2B clean-template fork/);
          assert.equal(observed, observedBeforeExecutionProbe,
            'cleanup-only recovered references cannot enter status/execution maps');
        }
        return recovered;
      },
      measureCostMicros: () => 0,
    });

    return {
      root, adapter, fixture, invocation, worker, sandboxId, exportId, recordId,
      getInfoEntered, releaseGetInfo,
      setNow(value) { now = value; fixture.setNow(value); },
      stats: () => ({ sandboxPresent, killCalls, observed, listed }),
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

test('managed recovery observes v3 journal and cleans through the real worker and E2B adapter', { timeout: 15_000 }, async () => {
  const scenario = await recoveryScenario();
  try {
    const recovered = await scenario.worker.recover(scenario.invocation.invocation_ref);
    assert.equal(recovered.state, 'failed_closed');
    const stats = scenario.stats();
    assert.equal(stats.sandboxPresent, false);
    assert.equal(stats.killCalls, 1);
    assert.ok(stats.observed >= 4, 'lookup and independent destruction verification both observe the sandbox');
    assert.ok(stats.listed >= 1, 'verification performs an exact metadata list');
    const terminal = await scenario.adapter.cleanupJournal.get(scenario.recordId);
    assert.equal(terminal.sandbox_kill_attempted, true);
    assert.equal(terminal.sandbox_state, 'verified_absent');
    assert.equal(terminal.export_state, 'verified_absent');
    assert.equal(scenario.adapter.savepoints.has(`e2b-workspace-export:${scenario.exportId}`), false);
    assert.equal(scenario.adapter.forks.has(`e2b-sandbox:${scenario.sandboxId}`), false);
  } finally {
    await rm(scenario.root, { recursive: true, force: true });
  }
});

test('lease expiry during adapter getInfo preflight prevents the last SDK kill dispatch', { timeout: 15_000 }, async () => {
  const scenario = await recoveryScenario({ blockGetInfoCall: 2 });
  try {
    const recovering = scenario.worker.recover(scenario.invocation.invocation_ref);
    await scenario.getInfoEntered;
    scenario.setNow('2026-09-05T12:00:40.000Z');
    scenario.releaseGetInfo();
    await assert.rejects(recovering);
    const stats = scenario.stats();
    assert.equal(stats.killCalls, 0);
    assert.equal(stats.sandboxPresent, true);
    const pending = await scenario.adapter.cleanupJournal.get(scenario.recordId);
    assert.equal(pending.sandbox_kill_attempted, true,
      'a durable pre-dispatch intent is conservatively latched when the lease expires');
    assert.equal(pending.last_error_code, 'WORKER_FENCE_FAILED',
      'the post-getInfo renewed-lease fence failure is retained as the cleanup outcome');
    assert.ok(['destroy_requested', 'unknown'].includes(pending.sandbox_state));
  } finally {
    scenario.releaseGetInfo();
    await rm(scenario.root, { recursive: true, force: true });
  }
});

test('unknown allocation and duplicate journal identities never become absence evidence', { timeout: 15_000 }, async () => {
  const unknown = await recoveryScenario({ noSandbox: true, unknownAllocation: true });
  try {
    await assert.rejects(unknown.worker.recover(unknown.invocation.invocation_ref), /exactly one sandbox/);
    const stats = unknown.stats();
    assert.equal(stats.killCalls, 0);
    assert.equal(stats.observed, 0);
    assert.ok(stats.listed > 0);
    const row = await unknown.adapter.cleanupJournal.get(unknown.recordId);
    assert.equal(row.sandbox_id, null);
    assert.equal(row.sandbox_absence_verified, false);
  } finally {
    await rm(unknown.root, { recursive: true, force: true });
  }

  const duplicate = await recoveryScenario({ duplicateRecord: true });
  try {
    await assert.rejects(duplicate.worker.recover(duplicate.invocation.invocation_ref), /Multiple durable managed cleanup rows/);
    assert.deepEqual(duplicate.stats(), { sandboxPresent: true, killCalls: 0, observed: 0, listed: 0 });
  } finally {
    await rm(duplicate.root, { recursive: true, force: true });
  }
});

test('rehashed v3 metadata that disagrees with its journal binding is rejected before SDK calls', { timeout: 15_000 }, async () => {
  const scenario = await recoveryScenario({ tamperMetadata: true });
  try {
    await assert.rejects(scenario.worker.recover(scenario.invocation.invocation_ref), /sandbox_metadata hash mismatch/);
    assert.deepEqual(scenario.stats(), { sandboxPresent: true, killCalls: 0, observed: 0, listed: 0 });
  } finally {
    await rm(scenario.root, { recursive: true, force: true });
  }
});

test('a durable kill-attempt latch survives adapter reconstruction and never retries an unknown kill', { timeout: 15_000 }, async () => {
  const scenario = await recoveryScenario({ killAttemptedBeforeRestart: true });
  try {
    await assert.rejects(scenario.worker.recover(scenario.invocation.invocation_ref));
    const stats = scenario.stats();
    assert.equal(stats.sandboxPresent, true);
    assert.equal(stats.killCalls, 0);
    const row = await scenario.adapter.cleanupJournal.get(scenario.recordId);
    assert.equal(row.sandbox_kill_attempted, true);
    assert.equal(row.sandbox_state, 'unknown');
    assert.equal(scenario.adapter.forks.has(`e2b-sandbox:${scenario.sandboxId}`), false,
      'reconstruction is cleanup-only and does not populate execution maps');
  } finally {
    await rm(scenario.root, { recursive: true, force: true });
  }
});

test('managed local export cleanup revalidates target identity after awaited authorization before rm', { timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'risk-fork-managed-export-fence-'));
  try {
    const source = path.join(root, 'source');
    const exportRoot = path.join(root, 'exports');
    await mkdir(source);
    await writeFile(path.join(source, 'payload.txt'), 'immutable fixture\n');
    const snapshot = await inspectRuntimeWorkspace(source);
    const exportId = `e2b_export_${randomUUID()}`;
    const exported = await createImmutableWorkspaceExport({
      source_workspace: source,
      export_root: exportRoot,
      export_id: exportId,
      expected_workspace_digest: snapshot.workspace_digest,
    });
    const target = exported.export_directory;
    const displaced = `${target}.authorized-original`;
    const outsideSentinel = path.join(root, 'outside-sentinel.txt');
    await writeFile(outsideSentinel, 'keep');
    await assert.rejects(destroyImmutableWorkspaceExport({
      export_root: exportRoot,
      export_id: exportId,
      beforeEffect: async (operation) => {
        if (operation === 'e2b.export.remove') {
          await new Promise((resolve) => setImmediate(resolve));
          await rename(target, displaced);
          await mkdir(target);
          await writeFile(path.join(target, 'replacement-sentinel.txt'), 'replacement');
        }
        return () => {};
      },
    }), /changed (during immutable export cleanup|after cleanup authorization)/);
    assert.equal(await readFile(outsideSentinel, 'utf8'), 'keep');
    assert.equal(await readFile(path.join(target, 'replacement-sentinel.txt'), 'utf8'), 'replacement');
    assert.equal(await readFile(path.join(displaced, 'payload', 'payload.txt'), 'utf8'), 'immutable fixture\n');
  } finally {
    await removeWritableTree(root);
    await rm(root, { recursive: true, force: true });
  }
});

test('managed export cleanup rechecks authority after the awaited authorizer continuation', { timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'risk-fork-managed-export-retirement-'));
  try {
    const source = path.join(root, 'source');
    const exportRoot = path.join(root, 'exports');
    await mkdir(source);
    await writeFile(path.join(source, 'payload.txt'), 'immutable fixture\n');
    const snapshot = await inspectRuntimeWorkspace(source);
    const exportId = `e2b_export_${randomUUID()}`;
    const exported = await createImmutableWorkspaceExport({
      source_workspace: source,
      export_root: exportRoot,
      export_id: exportId,
      expected_workspace_digest: snapshot.workspace_digest,
    });
    let authorityCurrent = true;
    let checks = 0;
    await assert.rejects(destroyImmutableWorkspaceExport({
      export_root: exportRoot,
      export_id: exportId,
      beforeEffect: async (operation) => {
        if (operation !== 'e2b.export.remove') return () => {};
        return () => {
          checks += 1;
          if (checks === 1) queueMicrotask(() => { authorityCurrent = false; });
          if (!authorityCurrent) throw new Error('managed effect authority is retired');
        };
      },
    }), /retired/);
    assert.ok(checks >= 2, 'the caller performs a final synchronous authority check after its last await');
    assert.equal(await readFile(path.join(exported.export_directory, 'payload', 'payload.txt'), 'utf8'),
      'immutable fixture\n', 'retirement after the first check prevents export removal');
  } finally {
    await removeWritableTree(root);
    await rm(root, { recursive: true, force: true });
  }
});
