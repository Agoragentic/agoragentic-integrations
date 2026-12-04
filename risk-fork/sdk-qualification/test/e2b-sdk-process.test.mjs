import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import {
  createE2BRuntimeSdkIntegrityVerifier,
  isE2BRuntimeSdkIntegrityVerifier,
  isE2BRuntimeSdkProcessIntegrityVerifier,
} from '../../src/e2b-qualification.mjs';
import {
  createE2BRuntimeSdkProcessBoundary,
  isE2BRuntimeSdkProcessBoundary,
  isE2BRuntimeSdkProcessPreEntryFailure,
  isE2BRuntimeSdkProcessSandboxClass,
} from '../../src/e2b-sdk-process.mjs';
import * as publicRoot from '../../src/index.mjs';
import * as publicQualification from '../../src/e2b-qualification.mjs';
import * as privateProcess from '../../src/e2b-sdk-process.mjs';
import { E2BRiskForkAdapter } from '../../src/adapters/e2b.mjs';

const hash = `sha256:${'a'.repeat(64)}`;
test('public entrypoints do not export a raw provider process capability', () => {
  for (const entry of [publicRoot, publicQualification]) {
    assert.equal(Object.hasOwn(entry, 'createE2BRuntimeSdkProcessBoundary'), false);
    assert.equal(Object.hasOwn(entry, 'isE2BRuntimeSdkProcessBoundary'), false);
    assert.equal(Object.hasOwn(entry, 'isE2BRuntimeSdkProcessPreEntryFailure'), false);
    assert.equal(Object.hasOwn(entry, 'isE2BRuntimeSdkProcessSandboxClass'), false);
    assert.equal(Object.hasOwn(entry, 'SandboxNotFoundError'), false);
    assert.equal(Object.hasOwn(entry, 'FileNotFoundError'), false);
    assert.equal(Object.hasOwn(entry, 'getE2BRuntimeSdkWorkerSourceHash'), false);
  }
});
test('adapter cannot configure provider process options without authentic signed qualification', () => {
  assert.throws(() => new E2BRiskForkAdapter({ sdkProcessOptions: options(),
    verifyAuthorityFreeSource: async () => ({}), trustedBootstrapArtifactHash: hash,
    trustedRunnerArtifactHash: hash }), /signed qualification/);
});
const options = () => ({ runtimeArtifactPath: path.join(os.tmpdir(), 'not-an-sdk-runtime.mjs'),
  runtimeArtifactHash: hash, nodeArtifactHash: hash,
  packageDirectory: path.join(os.tmpdir(), 'not-an-sdk-package') });

const cleanupScope = () => ({ attempt_intent_hash: hash, run_ref_hash: hash,
  template_id: 'synthetic-cleanup', sdk_integrity_hash: hash,
  metadata: { 'agoragentic.risk_fork.profile': 'agoragentic.risk-fork.e2b-live-qualification.v1',
    'agoragentic.risk_fork.run_hash': hash }, known_sandbox_ids: ['synthetic-id'], kill_attempted_ids: [] });

test('cleanup restriction rejects malformed scopes and unbounded lifetime before provider-key access', async () => {
  const pinned = { ...options(), workerSourceHash: privateProcess.getE2BRuntimeSdkWorkerSourceHash() };
  for (const changes of [
    { cleanupScope: null }, { cleanupScope: {} },
    { cleanupScope: { ...cleanupScope(), extra: true } },
    { cleanupScope: { ...cleanupScope(), metadata: {} } },
    { cleanupScope: { ...cleanupScope(), run_ref_hash: `sha256:${'b'.repeat(64)}` } },
    { cleanupScope: { ...cleanupScope(), known_sandbox_ids: ['duplicate', 'duplicate'] } },
    { cleanupScope: { ...cleanupScope(), known_sandbox_ids: Array(1) } },
    { cleanupScope: { ...cleanupScope(), known_sandbox_ids: Array.from({ length: 1_001 }, (_, i) => String(i)) } },
    { cleanupScope: { ...cleanupScope(), kill_attempted_ids: ['unknown'] } },
    { cleanupScope: cleanupScope(), workerSourceHash: undefined },
    { cleanupScope: cleanupScope(), lifetimeMs: 60_001 },
  ]) {
    let reads = 0;
    const request = { ...pinned, ...changes };
    Object.defineProperty(request, 'providerApiKey', { enumerable: true, get() { reads += 1; throw new Error('key read'); } });
    assert.throws(() => createE2BRuntimeSdkProcessBoundary(request), (error) => !/key read/.test(error.message));
    assert.equal(reads, 0);
  }
  const scope = cleanupScope();
  Object.defineProperty(scope, 'template_id', { enumerable: true, get() { throw new Error('accessor invoked'); } });
  assert.throws(() => createE2BRuntimeSdkProcessBoundary({ ...pinned, cleanupScope: scope }), /descriptor/);
  assert.throws(() => createE2BRuntimeSdkProcessBoundary({ ...options(), cleanupScope: cleanupScope() }), /explicit worker/);
  const boundary = createE2BRuntimeSdkProcessBoundary({ ...pinned, cleanupScope: cleanupScope() });
  assert.equal(boundary.metrics().process_starts, 0);
  assert.equal((await boundary.close()).provider_cleanup_verified, false);
});

test('an expected worker source pin is checked before provider-key access or process startup', async () => {
  assert.equal(typeof privateProcess.getE2BRuntimeSdkWorkerSourceHash, 'function');
  const expected = privateProcess.getE2BRuntimeSdkWorkerSourceHash();
  assert.match(expected, /^sha256:[a-f0-9]{64}$/);
  assert.equal(privateProcess.getE2BRuntimeSdkWorkerSourceHash(), expected);
  for (const wrong of [null, '', 'sha256:invalid', hash]) {
    let keyReads = 0;
    const request = { ...options(), workerSourceHash: wrong };
    Object.defineProperty(request, 'providerApiKey', { enumerable: true, get() {
      keyReads += 1; throw new Error('provider key must remain unread');
    } });
    assert.throws(() => createE2BRuntimeSdkProcessBoundary(request), (error) => {
      assert.doesNotMatch(error.message, /provider key must remain unread/);
      return true;
    });
    assert.equal(keyReads, 0);
  }
  const boundary = createE2BRuntimeSdkProcessBoundary({ ...options(), workerSourceHash: expected });
  assert.equal(boundary.metrics().process_starts, 0);
  await boundary.close();
});

test('SDK process capability and verifier brands reject copied and ordinary loader objects', async () => {
  const boundary = createE2BRuntimeSdkProcessBoundary(options());
  assert.equal(Object.isFrozen(boundary), true);
  assert.equal(isE2BRuntimeSdkProcessBoundary(boundary), true);
  assert.equal(isE2BRuntimeSdkProcessBoundary({ ...boundary }), false);
  assert.throws(() => createE2BRuntimeSdkIntegrityVerifier({ processBoundary: { ...boundary } }), /original/);
  const verifier = createE2BRuntimeSdkIntegrityVerifier({ processBoundary: boundary });
  assert.equal(isE2BRuntimeSdkIntegrityVerifier(verifier), true);
  assert.equal(isE2BRuntimeSdkProcessIntegrityVerifier(verifier), true);
  assert.equal(isE2BRuntimeSdkProcessIntegrityVerifier({ ...verifier }), false);
  assert.equal(isE2BRuntimeSdkProcessIntegrityVerifier(createE2BRuntimeSdkIntegrityVerifier()), false);
  await boundary.close();
});

test('private process pre-entry brands reject forged classes, proxies, and copied errors', () => {
  class ForgedSandbox {}
  const error = new Error('not entered');
  assert.equal(isE2BRuntimeSdkProcessSandboxClass(ForgedSandbox), false);
  assert.equal(isE2BRuntimeSdkProcessSandboxClass(new Proxy(ForgedSandbox, {})), false);
  assert.equal(isE2BRuntimeSdkProcessPreEntryFailure(error, ForgedSandbox), false);
  assert.equal(isE2BRuntimeSdkProcessPreEntryFailure({ ...error }, ForgedSandbox), false);
});

test('SDK process rejects alternate loaders, relative artifacts and missing exact pins before launch', () => {
  for (const extra of [{ sdkLoader() {} }, { SandboxClass: class {} }, { env: {} },
    { execArgv: ['--import=anything'] }, { runtimeArtifactPath: 'relative.mjs' },
    { nodeArtifactHash: undefined }, { lifetimeMs: 24 * 60 * 60 * 1_000 + 1 }, { deadlineMs: 99 },
    { providerApiKey: 'synthetic\0not-a-real-key' }, { providerApiKey: 'synthetic\nnot-a-real-key' }]) {
    assert.throws(() => createE2BRuntimeSdkProcessBoundary({ ...options(), ...extra }));
  }
});

test('SDK process lifetime accepts the adapter hard lease and keeps late read retirement explicit', async () => {
  const boundary = createE2BRuntimeSdkProcessBoundary({ ...options(), lifetimeMs: 24 * 60 * 60 * 1_000 });
  assert.equal(isE2BRuntimeSdkProcessBoundary(boundary), true);
  await boundary.close();
  const source = await (await import('node:fs/promises')).readFile(
    new URL('../../src/e2b-sdk-process.mjs', import.meta.url), 'utf8',
  );
  assert.match(source, /const MAX_PROVIDER_TIMEOUT_MS = 24 \* 60 \* 60 \* 1_000/);
  assert.match(source, /if \(retiring\.has\(value\)\)[\s\S]*?await stream\.cancel\(\)\.catch/);
});

test('SDK process verifier cannot combine a capability with in-process loading options', async () => {
  const boundary = createE2BRuntimeSdkProcessBoundary(options());
  for (const extra of [{ packageDirectory: options().packageDirectory }, { readOnlyRuntime: {} }]) {
    assert.throws(() => createE2BRuntimeSdkIntegrityVerifier({ processBoundary: boundary, ...extra }), /only/);
  }
  await boundary.close();
});

test('unsupported or unverified host profile fails before any SDK process or provider operation', async () => {
  const boundary = createE2BRuntimeSdkProcessBoundary(options());
  await assert.rejects(boundary.inspect(), { code: 'E2B_SDK_PROCESS_PROFILE_UNVERIFIED' });
  assert.equal(boundary.metrics().process_starts, 0);
  await assert.rejects(boundary.inspect());
  const cleanup = await boundary.close();
  assert.equal(cleanup.sdk_process_terminated, true);
  assert.equal(cleanup.provider_cleanup_verified, false);
  assert.equal(cleanup.provider_outcome, 'unknown');
});

test('read-only SDK inspection requires a closed explicit runtime artifact profile', () => {
  assert.throws(() => createE2BRuntimeSdkIntegrityVerifier({ readOnlyRuntime: {
    runtimeArtifactPath: options().runtimeArtifactPath, runtimeArtifactHash: hash, nodeArtifactHash: hash,
  } }), /explicit/);
  assert.throws(() => createE2BRuntimeSdkIntegrityVerifier({ packageDirectory: options().packageDirectory,
    readOnlyRuntime: { runtimeArtifactPath: 'relative', runtimeArtifactHash: hash, nodeArtifactHash: hash } }), /canonical/);
});

test('local SDK lifecycle counters are immutable and never claim remote cleanup or qualification', async () => {
  const boundary = createE2BRuntimeSdkProcessBoundary(options());
  const metrics = boundary.metrics();
  assert.equal(Object.isFrozen(metrics), true);
  assert.equal(metrics.production_qualified, false);
  assert.equal(metrics.provider_cleanup_verified, false);
  assert.equal(metrics.process_starts, 0);
  await boundary.close();
  assert.equal(boundary.metrics().sdk_process_retired, true);
  assert.equal(metrics.sdk_process_retired, false, 'counter snapshots are detached');
});
