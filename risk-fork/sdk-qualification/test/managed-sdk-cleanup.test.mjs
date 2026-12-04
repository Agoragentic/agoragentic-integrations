import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  createE2BRuntimeSdkProcessBoundary, getE2BRuntimeSdkWorkerSourceHash,
} from '../../src/e2b-sdk-process.mjs';
import {
  createManagedEffectAuthority, retireManagedEffectAuthority,
} from '../../src/adapters/e2b-managed-effect-authority.mjs';

// Runs the actual serialized worker and source SDK verifier with a synthetic
// package. Explicitly requires a disposable hardened Linux lab; ordinary test
// runs report a skip rather than pretending to qualify this process boundary.
const enabled = process.env.RISK_FORK_MANAGED_SDK_LAB === '1';
const lab = (name, fn) => test(name, {
  skip: enabled ? false : 'Requires the owned network-none read-only nonroot Linux lab',
  timeout: 15_000,
}, fn);
const root = '/tmp/risk-fork-managed-sdk-cleanup';
const statePath = root + '/state.json';
const effectsPath = root + '/effects.jsonl';
const effectsTargetPath = root + '/effects-target.jsonl';
const sha = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const runtimePath = fileURLToPath(new URL('./fixtures/managed-sdk/runtime.mjs', import.meta.url));
const packageDirectory = fileURLToPath(new URL('./fixtures/managed-sdk/e2b/', import.meta.url)).replace(/[\\/]$/, '');
const resourceRef = 'e2b-sandbox:managed-fixture';
const binding = {
  tenant_id: 'synthetic-tenant', invocation_ref: 'synthetic-invocation',
  provider_binding_hash: sha('synthetic-binding'), provider_recovery_key: sha('synthetic-recovery'),
};
function metadata() {
  return {
    'agoragentic.risk_fork.schema': 'v2',
    'agoragentic.risk_fork.profile': 'agoragentic.risk-fork.e2b-clean-template.managed.v2',
    'agoragentic.risk_fork.cleanup_ref': 'cleanup:synthetic',
    ...Object.fromEntries(['capsule_hash', 'workspace_manifest_hash', 'identity_hash',
      'network_policy_hash', 'template_hash', 'bootstrap_artifact_hash',
      'runner_artifact_hash', 'tenant_id_hash', 'invocation_ref_hash',
      'provider_binding_hash', 'provider_recovery_key'].map((key) =>
      ['agoragentic.risk_fork.' + key, sha(key)])),
  };
}
const item = () => ({ sandboxId: 'managed-fixture', templateId: 'synthetic-template', metadata: metadata() });
const effects = async () => (await readFile(effectsPath, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
async function opened(t, { pages = 1, items = [item()], effectsMode = 'present' } = {}) {
  assert.equal(process.platform, 'linux');
  assert.notEqual(process.getuid(), 0);
  await mkdir(root, { mode: 0o700 }); // Never overwrite an existing test scope.
  let boundary;
  t.after(async () => {
    try {
      if (boundary) {
        const closed = await boundary.close();
        assert.equal(closed.sdk_process_terminated, true);
        assert.equal(closed.provider_cleanup_verified, false);
        assert.equal(boundary.metrics().production_qualified, false);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await writeFile(statePath, JSON.stringify({ pages, items }), { flag: 'wx', mode: 0o600 });
  if (effectsMode === 'present') {
    await writeFile(effectsPath, '', { flag: 'wx', mode: 0o600 });
  } else if (effectsMode === 'symlink') {
    await writeFile(effectsTargetPath, 'sentinel\n', { flag: 'wx', mode: 0o600 });
    await symlink(effectsTargetPath, effectsPath);
  } else if (effectsMode !== 'missing') {
    throw new Error('Unsupported synthetic effects-file setup');
  }
  boundary = createE2BRuntimeSdkProcessBoundary({
    runtimeArtifactPath: runtimePath, runtimeArtifactHash: sha(await readFile(runtimePath)),
    packageDirectory, nodeArtifactHash: sha(await readFile(process.execPath)),
    workerSourceHash: getE2BRuntimeSdkWorkerSourceHash(), deadlineMs: 2_000, lifetimeMs: 10_000,
  });
  const sdkBinding = await boundary.inspect();
  const { module } = await boundary.load(sdkBinding);
  const scope = {
    schema: 'agoragentic.risk-fork.e2b-managed-cleanup-scope.v1',
    resource_ref: resourceRef, template_id: 'synthetic-template',
    metadata: metadata(), sdk_integrity_hash: sdkBinding.integrity_hash,
    known_sandbox_ids: ['managed-fixture'],
  };
  const calls = [];
  const authority = (method = 'destroyFork', fence = async () => {}) => createManagedEffectAuthority({
    binding, method, resourceRef, isActive: () => true,
    fence: async (request) => { calls.push(request.operation); await fence(request); },
  });
  return { boundary, managed: module.managedCleanup, scope, calls, authority, effectsTargetPath };
}

lab('managed child refuses a missing precreated effects file without recreating it', async (t) => {
  const f = await opened(t, { effectsMode: 'missing' });
  await assert.rejects(f.managed.getInfo({ sandboxId: 'managed-fixture', scope: f.scope, authority: f.authority() }));
  await assert.rejects(readFile(effectsPath), { code: 'ENOENT' });
});

lab('managed child refuses a symlink effects file without modifying its target', async (t) => {
  const f = await opened(t, { effectsMode: 'symlink' });
  await assert.rejects(f.managed.getInfo({ sandboxId: 'managed-fixture', scope: f.scope, authority: f.authority() }));
  assert.equal((await lstat(effectsPath)).isSymbolicLink(), true);
  assert.equal(await readFile(f.effectsTargetPath, 'utf8'), 'sentinel\n');
});

lab('managed child performs exact observe/list/kill with canonical metadata and fresh permits', async (t) => {
  const f = await opened(t);
  f.scope.metadata = Object.fromEntries(Object.entries(f.scope.metadata).reverse());
  const authority = f.authority();
  assert.equal((await f.managed.getInfo({ sandboxId: 'managed-fixture', scope: f.scope, authority })).sandboxId, 'managed-fixture');
  assert.deepEqual((await f.managed.listExact({ scope: f.scope, authority })).items, [item()]);
  assert.equal(await f.managed.kill({ sandboxId: 'managed-fixture', scope: f.scope, authority }), true);
  assert.deepEqual(f.calls, ['e2b.sandbox.observe', 'e2b.sandbox.list', 'e2b.sandbox.list',
    'e2b.sandbox.observe', 'e2b.sandbox.kill']);
  const observed = await effects();
  assert.deepEqual(observed.map((entry) => entry.kind), ['observe', 'list', 'page', 'observe', 'kill']);
  assert.ok(observed.every((entry) => entry.pid !== process.pid && entry.timeout_ms > 0));
  assert.deepEqual(observed.find((entry) => entry.kind === 'list').query,
    { state: ['running', 'paused'], metadata: metadata() });
  assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')).items, []);
  assert.equal(f.boundary.metrics().process_starts, 1);
});

lab('managed child denies lookup before SDK dispatch when current host authority rejects', async (t) => {
  const f = await opened(t);
  const authority = f.authority('recoveryLookup', async () => { throw new Error('synthetic revoked credential'); });
  await assert.rejects(f.managed.getInfo({ sandboxId: 'managed-fixture', scope: f.scope, authority }));
  assert.deepEqual(f.calls, ['e2b.sandbox.observe']);
  assert.deepEqual(await effects(), []);
});

lab('managed child fences kill after internal getInfo and denies it without claiming absence', async (t) => {
  const f = await opened(t);
  const authority = f.authority('destroyFork', async ({ operation }) => {
    if (operation === 'e2b.sandbox.kill') throw new Error('synthetic revocation after read');
  });
  await assert.rejects(f.managed.kill({ sandboxId: 'managed-fixture', scope: f.scope, authority }));
  assert.deepEqual(f.calls, ['e2b.sandbox.observe', 'e2b.sandbox.kill']);
  assert.deepEqual((await effects()).map((entry) => entry.kind), ['observe']);
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).items.length, 1);
  assert.equal(f.boundary.metrics().provider_cleanup_verified, false);
});

lab('managed child reacquires authority for each list page', async (t) => {
  const f = await opened(t, { pages: 2 });
  let count = 0;
  const authority = f.authority('recoveryLookup', async () => {
    if (++count === 3) throw new Error('synthetic expiry before second page');
  });
  await assert.rejects(f.managed.listExact({ scope: f.scope, authority }));
  assert.equal(count, 3);
  assert.deepEqual((await effects()).map((entry) => entry.kind), ['list', 'page']);
});

lab('managed child rejects forged capability and non-data scope before SDK effects', async (t) => {
  const f = await opened(t);
  await assert.rejects(f.managed.getInfo({ sandboxId: 'managed-fixture', scope: f.scope, authority: {} }));
  const ids = ['managed-fixture'];
  let reads = 0;
  Object.defineProperty(ids, '0', { enumerable: true, get() { reads += 1; return 'managed-fixture'; } });
  await assert.rejects(f.managed.getInfo({ sandboxId: 'managed-fixture',
    scope: { ...f.scope, known_sandbox_ids: ids }, authority: f.authority() }));
  assert.equal(reads, 0);
  assert.deepEqual(await effects(), []);
});

lab('managed child control permits do not deadlock four bounded concurrent lookups', async (t) => {
  const f = await opened(t);
  const results = await Promise.all(Array.from({ length: 4 }, () => f.managed.getInfo({
    sandboxId: 'managed-fixture', scope: f.scope, authority: f.authority(),
  })));
  assert.equal(results.length, 4);
  assert.equal(f.calls.length, 4);
  assert.deepEqual((await effects()).map((entry) => entry.kind), Array(4).fill('observe'));
});

lab('managed child rejects mismatched provider metadata before kill dispatch', async (t) => {
  const wrong = item();
  wrong.metadata['agoragentic.risk_fork.tenant_id_hash'] = sha('different-tenant');
  const f = await opened(t, { items: [wrong] });
  await assert.rejects(f.managed.kill({ sandboxId: 'managed-fixture', scope: f.scope, authority: f.authority() }));
  assert.deepEqual((await effects()).map((entry) => entry.kind), ['observe']);
  assert.deepEqual(f.calls, ['e2b.sandbox.observe']);
});

lab('managed child accepts a distinct next preflight coalesced with the actual permit acknowledgement', async (t) => {
  const childProcess = createRequire(import.meta.url)('node:child_process');
  const originalSpawn = childProcess.spawn;
  let pendingPreflight;
  let heldAcknowledgement;
  const coalescedPairs = [];
  childProcess.spawn = (...args) => {
    const child = originalSpawn(...args);
    const on = child.stdout.on;
    child.stdout.on = function (event, listener) {
      if (event !== 'data') return on.call(this, event, listener);
      let buffer = '';
      return on.call(this, event, (chunk) => {
        buffer += chunk.toString();
        for (let end; (end = buffer.indexOf('\n')) >= 0;) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          const frame = JSON.parse(line);
          if (frame.type === 'effect_preflight') {
            if (heldAcknowledgement) {
              const previous = heldAcknowledgement.preflight;
              coalescedPairs.push({
                actualPermitAccepted: heldAcknowledgement.frame.result?.accepted === true,
                sameRequest: previous.request_id === frame.request_id,
                nextSequence: frame.sequence === previous.sequence + 1,
                distinctOperation: frame.operation !== previous.operation,
                operations: [previous.operation, frame.operation],
              });
              listener(Buffer.from(`${heldAcknowledgement.line}\n${line}\n`));
              heldAcknowledgement = null;
              pendingPreflight = frame;
              continue;
            }
            pendingPreflight = frame;
            listener(Buffer.from(`${line}\n`));
            continue;
          }
          if (frame.result?.accepted === true && Number.isSafeInteger(frame.id) && pendingPreflight) {
            heldAcknowledgement = { line, frame, preflight: pendingPreflight };
            pendingPreflight = undefined;
            continue;
          }
          if (heldAcknowledgement) {
            listener(Buffer.from(`${heldAcknowledgement.line}\n`));
            heldAcknowledgement = null;
          }
          listener(Buffer.from(`${line}\n`));
        }
      });
    };
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => { childProcess.spawn = originalSpawn; syncBuiltinESMExports(); });

  const f = await opened(t);
  let result;
  let operationError;
  try {
    result = await f.managed.kill({
      sandboxId: 'managed-fixture', scope: f.scope, authority: f.authority(),
    });
  } catch (error) { operationError = error; }
  assert.deepEqual(coalescedPairs, [{
    actualPermitAccepted: true,
    sameRequest: true,
    nextSequence: true,
    distinctOperation: true,
    operations: ['e2b.sandbox.observe', 'e2b.sandbox.kill'],
  }]);
  assert.ifError(operationError);
  assert.equal(result, true);
  assert.deepEqual(f.calls, ['e2b.sandbox.observe', 'e2b.sandbox.kill']);
  assert.deepEqual((await effects()).map((entry) => entry.kind), ['observe', 'kill']);
  assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')).items, []);
});

lab('managed child retires on a permit acknowledgement with unexpected fields', async (t) => {
  const childProcess = createRequire(import.meta.url)('node:child_process');
  const originalSpawn = childProcess.spawn;
  let malformed = 0;
  childProcess.spawn = (...args) => {
    const child = originalSpawn(...args);
    const on = child.stdout.on;
    child.stdout.on = function (event, listener) {
      if (event !== 'data') return on.call(this, event, listener);
      let buffer = '';
      return on.call(this, event, (chunk) => {
        buffer += chunk.toString();
        for (let end; (end = buffer.indexOf('\n')) >= 0;) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          const frame = JSON.parse(line);
          if (frame.result?.accepted === true && Number.isSafeInteger(frame.id)) {
            frame.result.extra = true;
            malformed += 1;
            listener(Buffer.from(JSON.stringify(frame) + '\n'));
          } else listener(Buffer.from(line + '\n'));
        }
      });
    };
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => { childProcess.spawn = originalSpawn; syncBuiltinESMExports(); });

  const f = await opened(t);
  await assert.rejects(f.managed.getInfo({
    sandboxId: 'managed-fixture', scope: f.scope, authority: f.authority('recoveryLookup'),
  }));
  assert.equal(malformed, 1);
  assert.deepEqual((await effects()).map((entry) => entry.kind), ['observe']);
  assert.equal(f.boundary.metrics().production_qualified, false);
});

lab('managed child rejects a distinct next preflight while the first fence is pending', async (t) => {
  const childProcess = createRequire(import.meta.url)('node:child_process');
  const originalSpawn = childProcess.spawn;
  let injected = 0;
  childProcess.spawn = (...args) => {
    const child = originalSpawn(...args);
    const on = child.stdout.on;
    child.stdout.on = function (event, listener) {
      if (event !== 'data') return on.call(this, event, listener);
      let buffer = '';
      return on.call(this, event, (chunk) => {
        buffer += chunk.toString();
        for (let end; (end = buffer.indexOf('\n')) >= 0;) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          const frame = JSON.parse(line);
          listener(Buffer.from(line + '\n'));
          if (frame.type === 'effect_preflight' && injected++ === 0) {
            const nonce = frame.nonce.slice(0, -1) + (frame.nonce.endsWith('0') ? '1' : '0');
            listener(Buffer.from(JSON.stringify({ ...frame, sequence: frame.sequence + 1, nonce }) + '\n'));
          }
        }
      });
    };
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => { childProcess.spawn = originalSpawn; syncBuiltinESMExports(); });

  const f = await opened(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  let fenceCalls = 0;
  const authority = f.authority('recoveryLookup', async () => { fenceCalls += 1; await gate; });
  try {
    await assert.rejects(f.managed.getInfo({ sandboxId: 'managed-fixture', scope: f.scope, authority }));
  } finally { release(); }
  assert.equal(injected, 1);
  assert.equal(fenceCalls, 1);
  assert.deepEqual(await effects(), []);
  assert.equal(f.boundary.metrics().request_deadlines_exceeded, 0);
});

lab('managed child rejects false permit ACK before a coalesced next preflight', async (t) => {
  const childProcess = createRequire(import.meta.url)('node:child_process');
  const originalSpawn = childProcess.spawn;
  let pendingPreflight;
  let heldAcknowledgement;
  const coalesced = [];
  childProcess.spawn = (...args) => {
    const child = originalSpawn(...args);
    const on = child.stdout.on;
    child.stdout.on = function (event, listener) {
      if (event !== 'data') return on.call(this, event, listener);
      let buffer = '';
      return on.call(this, event, (chunk) => {
        buffer += chunk.toString();
        for (let end; (end = buffer.indexOf('\n')) >= 0;) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          const frame = JSON.parse(line);
          if (frame.type === 'effect_preflight') {
            if (heldAcknowledgement) {
              const denied = { ...heldAcknowledgement.frame, result: { accepted: false } };
              const previous = heldAcknowledgement.preflight;
              coalesced.push({
                denied: denied.result.accepted === false,
                sameRequest: previous.request_id === frame.request_id,
                nextSequence: frame.sequence === previous.sequence + 1,
                distinctOperation: frame.operation !== previous.operation,
                operations: [previous.operation, frame.operation],
              });
              listener(Buffer.from(`${JSON.stringify(denied)}\n${line}\n`));
              heldAcknowledgement = null;
              pendingPreflight = frame;
              continue;
            }
            pendingPreflight = frame;
            listener(Buffer.from(`${line}\n`));
            continue;
          }
          if (frame.result?.accepted === true && Number.isSafeInteger(frame.id) && pendingPreflight) {
            heldAcknowledgement = { line, frame, preflight: pendingPreflight };
            pendingPreflight = undefined;
            continue;
          }
          if (heldAcknowledgement) {
            listener(Buffer.from(`${heldAcknowledgement.line}\n`));
            heldAcknowledgement = null;
          }
          listener(Buffer.from(`${line}\n`));
        }
      });
    };
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => { childProcess.spawn = originalSpawn; syncBuiltinESMExports(); });

  const f = await opened(t);
  let fenceCalls = 0;
  const authority = f.authority('destroyFork', async () => { fenceCalls += 1; });
  await assert.rejects(f.managed.kill({ sandboxId: 'managed-fixture', scope: f.scope, authority }));
  assert.deepEqual(coalesced, [{
    denied: true,
    sameRequest: true,
    nextSequence: true,
    distinctOperation: true,
    operations: ['e2b.sandbox.observe', 'e2b.sandbox.kill'],
  }]);
  assert.equal(fenceCalls, 1);
  assert.deepEqual(f.calls, ['e2b.sandbox.observe']);
  assert.deepEqual((await effects()).map((entry) => entry.kind), ['observe']);
  assert.equal(f.boundary.metrics().request_deadlines_exceeded, 0);
});

lab('managed child parent refuses replayed preflight while its first authority check waits', async (t) => {
  const childProcess = createRequire(import.meta.url)('node:child_process');
  const originalSpawn = childProcess.spawn;
  let duplicated = 0;
  childProcess.spawn = (...args) => {
    const child = originalSpawn(...args);
    const on = child.stdout.on;
    child.stdout.on = function (event, listener) {
      if (event !== 'data') return on.call(this, event, listener);
      let buffer = '';
      return on.call(this, event, (chunk) => {
        buffer += chunk.toString();
        for (let end; (end = buffer.indexOf('\n')) >= 0;) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          const frame = JSON.parse(line);
          listener(Buffer.from(line + '\n'));
          if (frame.type === 'effect_preflight' && duplicated++ === 0) listener(Buffer.from(line + '\n'));
        }
      });
    };
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => { childProcess.spawn = originalSpawn; syncBuiltinESMExports(); });
  const f = await opened(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const authority = f.authority('recoveryLookup', async () => gate);
  await assert.rejects(f.managed.getInfo({ sandboxId: 'managed-fixture', scope: f.scope, authority }));
  release();
  assert.equal(duplicated, 1);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await effects(), []);
});

lab('managed child final permit check catches retirement after async fence resolves', async (t) => {
  const f = await opened(t);
  let activeReads = 0;
  let authority;
  authority = createManagedEffectAuthority({
    binding, method: 'recoveryLookup', resourceRef,
    isActive: () => {
      if (++activeReads === 2) queueMicrotask(() => retireManagedEffectAuthority(authority));
      return true;
    },
    fence: async () => {},
  });
  await assert.rejects(f.managed.getInfo({ sandboxId: 'managed-fixture', scope: f.scope, authority }));
  assert.ok(activeReads >= 2);
  assert.deepEqual(await effects(), []);
});
