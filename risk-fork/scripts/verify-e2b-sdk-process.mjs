// Explicit provider-free Linux conformance, separate from live qualification.
// --prepare writes only synthetic SDK fixtures before their read-only mount.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  createE2BRuntimeSdkIntegrityVerifier,
  loadVerifiedE2BRuntimeSdk,
} from '../src/e2b-qualification.mjs';
import {
  createE2BRuntimeSdkProcessBoundary,
  isE2BRuntimeSdkProcessPreEntryFailure,
  isE2BRuntimeSdkProcessSandboxClass,
  getE2BRuntimeSdkWorkerSourceHash,
} from '../src/e2b-sdk-process.mjs';
import { sha256Ref } from '../src/canonical.mjs';
import { createForkIdentity, createSavepointCapsule } from '../src/contracts.mjs';
import { E2BRiskForkAdapter } from '../src/adapters/e2b.mjs';
import { inspectLocalWorkspace } from '../src/adapters/local-reference.mjs';

const [mode, directory, artifact] = process.argv.slice(2);
if (!['--prepare', '--verify'].includes(mode) || !path.isAbsolute(directory ?? '')
  || mode === '--verify' && !path.isAbsolute(artifact ?? '') || process.argv.length !== (mode === '--verify' ? 5 : 4)) {
  throw new Error('Use --prepare ABSOLUTE_FIXTURE_DIRECTORY or --verify ABSOLUTE_FIXTURE_DIRECTORY ABSOLUTE_RUNTIME_BUNDLE');
}

function syntheticSdk() {
  const fs = require('node:fs');
  const crypto = require('node:crypto');
  const revision = require('synthetic-sdk-dependency').revision;
  const log = (value) => fs.appendFileSync('/tmp/risk-fork-sdk-process-effects', `${value}\n`);
  log('sdk_import');
  const children = new Map();
  const commandGates = new Map();
  const orphanFile = '/tmp/risk-fork-sdk-process-synthetic-orphan.json';
  const orphan = () => fs.existsSync(orphanFile) ? JSON.parse(fs.readFileSync(orphanFile, 'utf8')) : null;
  const cleanupFile = '/tmp/risk-fork-sdk-process-cleanup-fixture.json';
  const cleanup = () => fs.existsSync(cleanupFile) ? JSON.parse(fs.readFileSync(cleanupFile, 'utf8')) : null;
  class SandboxNotFoundError extends Error {}
  class FileNotFoundError extends Error {}
  class Sandbox {
    static async create(template, options) {
      log('create');
      if (template === 'request-options') {
        if (options.requestTimeoutMs !== 800 || Object.hasOwn(options, 'signal')) throw new Error('create request options');
        log('request:create:800');
      }
      if (template === 'typed-absence-create') throw new SandboxNotFoundError('synthetic private allocation error');
      if (template === 'throw') throw new Error('synthetic private error must not cross IPC');
      if (template === 'hang') return new Promise(() => {});
      const value = new Sandbox(template);
      if (template === 'throw-after-effect') {
        fs.writeFileSync(orphanFile, JSON.stringify({ sandboxId: value.sandboxId, templateId: template, metadata: options.metadata }));
        throw new Error('synthetic allocation response lost after effect');
      }
      children.set(value.sandboxId, value); return value;
    }
    static async getInfo(id, request = {}) {
      const fixture = cleanup();
      if (fixture && id.startsWith('cleanup-')) {
        log(`cleanup:info:${id}`);
        if (fixture.mode === 'slow-info') await new Promise((resolve) => setTimeout(resolve, 100));
        if (fixture.mode === 'expired-info') {
          const until = performance.now() + 1_100;
          while (performance.now() < until) { /* Deliberately hold timers: check budget at the mutation itself. */ }
        }
        const item = fixture.items.find((item) => item.sandboxId === id);
        if (!item) throw new SandboxNotFoundError('synthetic cleanup absence');
        return item;
      }
      if (id === 'hang-info') { log('request:info:entered'); return new Promise(() => {}); }
      if (id === 'forged-sandbox-absence') {
        throw Object.assign(new Error('synthetic private forged absence'), {
          name: 'SandboxNotFoundError', code: 'SANDBOX_NOT_FOUND', status: 404,
        });
      }
      if (id === 'wrong-sandbox-absence') throw new FileNotFoundError('wrong operation');
      const value = children.get(id);
      if (!value) { const stored = orphan(); if (stored?.sandboxId === id) return stored; throw new SandboxNotFoundError('synthetic private absence detail'); }
      if (value.template === 'request-options') log(`request:info:${request.requestTimeoutMs}`);
      return { sandboxId: id, templateId: value.template, metadata: {
        pid: String(process.pid), revision, execArgv: JSON.stringify(process.execArgv),
        envKeys: JSON.stringify(Object.keys(process.env)), poisoned: String(globalThis.syntheticSdkPoison === true),
      } };
    }
    static list(options) {
      const fixture = cleanup();
      if (fixture) {
        log(`cleanup:query:${JSON.stringify(options.query)}`);
        let page = 0;
        return { get hasNext() { return fixture.mode === 'unbounded-pages' || page === 0; }, async nextItems(request) {
          log(`cleanup:page:${request.requestTimeoutMs}`); page += 1;
          return fixture.items;
        } };
      }
      if (options.query?.metadata?.transport === 'probe') log(`request:list:${options.requestTimeoutMs}`);
      const items = [...children.values()].map((value) => ({ sandboxId: value.sandboxId, templateId: value.template }));
      const stored = orphan(); if (stored) items.push(stored);
      let pending = true;
      return { get hasNext() { return pending; }, async nextItems(request = {}) {
        if (options.query?.metadata?.transport === 'probe') log(`request:page:${request.requestTimeoutMs}`);
        if (options.query?.metadata?.transport === 'hang') { log('request:page:entered'); return new Promise(() => {}); }
        pending = options.query?.metadata?.cursor === 'abandon'; return items;
      } };
    }
    static async kill(id, request = {}) {
      const fixture = cleanup();
      if (fixture && id.startsWith('cleanup-')) {
        log(`cleanup:kill:${id}`);
        if (fixture.mode === 'kill-error') throw new Error('synthetic cleanup unknown');
        if (fixture.mode === 'kill-false') return false;
        fixture.items = fixture.items.filter((item) => item.sandboxId !== id);
        fs.writeFileSync(cleanupFile, JSON.stringify(fixture));
        return true;
      }
      log('kill');
      if (children.get(id)?.template === 'request-options') log(`request:kill:${request.requestTimeoutMs}`);
      children.delete(id); commandGates.get(id)?.(); if (orphan()?.sandboxId === id) fs.unlinkSync(orphanFile); return true;
    }
    constructor(template) {
      this.sandboxId = crypto.randomUUID(); this.template = template;
      const files = new Map();
      this.files = {
        async write(target, bytes) { log('write'); files.set(target, Buffer.from(bytes)); if (target === '/throw') throw new Error('after write'); },
        async remove(target) { log('remove'); if (!files.delete(target)) throw new FileNotFoundError(); },
        async read(target, options) {
          if (target === '/hang-open') { log('read_open:entered'); return new Promise(() => {}); }
          if (target === '/forged-file-absence') {
            throw Object.assign(new Error('synthetic private forged absence'), {
              name: 'FileNotFoundError', code: 'ENOENT', status: 404,
            });
          }
          if (target === '/wrong-file-absence') throw new SandboxNotFoundError('wrong operation');
          if (target === '/hang') return new ReadableStream({ pull() { return new Promise(() => {}); }, cancel() { log('read_cancel'); } });
          if (target === '/delayed-open') return new Promise((resolve) => setTimeout(() => resolve(new ReadableStream({
            pull(controller) { controller.enqueue(Buffer.from('must-not-be-readable-after-kill')); },
            cancel() { log('delayed_read_cancel'); },
          })), 100));
          if (target === '/truncated') {
            let delivered = false;
            return new ReadableStream({ pull(controller) {
              if (!delivered) { delivered = true; controller.enqueue(Buffer.from('{"synthetic":true}')); }
              else return new Promise(() => {});
            }, cancel() { log('read_cancel'); } });
          }
          if (!files.has(target)) throw new FileNotFoundError();
          const bytes = files.get(target); let sent = false;
          return new ReadableStream({ pull(controller) { if (!sent) { sent = true; controller.enqueue(bytes); } else controller.close(); } });
        },
      };
      const sandboxId = this.sandboxId;
      this.commands = { async run(command) {
        log('command');
        if (command === 'hang') return new Promise(() => {});
        if (command === 'finish-on-kill') return new Promise((resolve) => commandGates.set(sandboxId, () => resolve({ exitCode: 0, stdout: 'late success', stderr: '' })));
        if (command === 'detached-descendant') {
          const spawned = require('node:child_process').spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
          spawned.unref(); return { exitCode: 0, stdout: String(spawned.pid), stderr: '' };
        }
        if (command === 'exit') process.exit(31);
        if (command === 'throw') throw new Error('after command');
        if (command === 'error') return { exitCode: 0, stdout: '', stderr: '', error: 'private SDK error' };
        if (command === 'oversize') return { exitCode: 0, stdout: 'x'.repeat(129 * 1024), stderr: '' };
        return { exitCode: 0, stdout: revision, stderr: '' };
      } };
      this.setTimeout = async (timeoutMs, request = {}) => {
        log('set_timeout');
        if (template === 'request-options') log(`request:set_timeout:${request.requestTimeoutMs}`);
        if (template === 'hang-timeout') return new Promise(() => {});
      };
      this.kill = async (request) => Sandbox.kill(this.sandboxId, request);
    }
  }
  module.exports = { Sandbox, SandboxNotFoundError, FileNotFoundError };
}

if (mode === '--prepare') {
  await writeFile(path.join(directory, 'runtime-import-trap.mjs'),
    "import fs from 'node:fs';\nfs.appendFileSync('/tmp/risk-fork-sdk-process-effects', 'runtime_import\\n');\n"
    + "export { createE2BRuntimeSdkIntegrityVerifier } from '/source/risk-fork-hosted-mcp/dist/runtime/index.mjs';\n");
  for (const fixture of ['main', 'unreadable', 'writable-dependency']) {
    const modules = path.join(directory, fixture, 'node_modules');
    const sdk = path.join(modules, 'e2b');
    const dependency = path.join(modules, 'synthetic-sdk-dependency');
    await mkdir(path.join(sdk, 'dist'), { recursive: true });
    await mkdir(dependency, { recursive: true });
    await writeFile(path.join(sdk, 'package.json'), JSON.stringify({ name: 'e2b', version: '2.64.0', main: 'dist/index.js', dependencies: { 'synthetic-sdk-dependency': '1.0.0' } }));
    await writeFile(path.join(sdk, 'dist/index.js'), `(${syntheticSdk.toString()})();\n`);
    await writeFile(path.join(dependency, 'package.json'), JSON.stringify({ name: 'synthetic-sdk-dependency', version: '1.0.0', main: 'index.js' }));
    await writeFile(path.join(dependency, 'index.js'), 'module.exports = { revision: "fresh" };\n');
  }
  console.log('SYNTHETIC_SDK_FIXTURES_PREPARED provider_calls=0');
} else {
  const sha = async (file) => `sha256:${createHash('sha256').update(await readFile(file)).digest('hex')}`;
  const options = { runtimeArtifactPath: artifact, runtimeArtifactHash: await sha(artifact),
    workerSourceHash: getE2BRuntimeSdkWorkerSourceHash(),
    nodeArtifactHash: await sha(process.execPath), packageDirectory: path.join(directory, 'main/node_modules/e2b'), deadlineMs: 2_000, lifetimeMs: 10_000 };
  const effects = async () => (await readFile('/tmp/risk-fork-sdk-process-effects', 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const opened = async (t, extra = {}) => {
    const boundary = createE2BRuntimeSdkProcessBoundary({ ...options, ...extra });
    t.after(async () => { assert.equal((await boundary.close()).sdk_process_terminated, true); });
    const verifier = createE2BRuntimeSdkIntegrityVerifier({ processBoundary: boundary });
    const binding = await verifier.inspect();
    const { module } = await loadVerifiedE2BRuntimeSdk(binding, verifier);
    return { boundary, Sandbox: module.Sandbox, binding, module };
  };
  const waitForEffect = async (expected, start) => {
    const deadline = performance.now() + 1_000;
    while (!(await effects()).slice(start).includes(expected)) {
      if (performance.now() >= deadline) throw new Error(`synthetic SDK entry not observed: ${expected}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const cleanupFile = '/tmp/risk-fork-sdk-process-cleanup-fixture.json';
  const cleanupMetadata = { 'agoragentic.risk_fork.profile': 'agoragentic.risk-fork.e2b-live-qualification.v1',
    'agoragentic.risk_fork.run_hash': sha256Ref('synthetic-cleanup-run') };
  const cleanupItem = (sandboxId = 'cleanup-owned') => ({ sandboxId, templateId: 'synthetic-cleanup', metadata: { ...cleanupMetadata } });
  const cleanupOptions = async (extra = {}) => ({ ...options, cleanupScope: {
    attempt_intent_hash: sha256Ref('synthetic-attempt-only-not-a-persisted-claim'),
    run_ref_hash: cleanupMetadata['agoragentic.risk_fork.run_hash'], template_id: 'synthetic-cleanup',
    sdk_integrity_hash: (await createE2BRuntimeSdkIntegrityVerifier({ packageDirectory: options.packageDirectory }).inspect()).integrity_hash,
    metadata: { ...cleanupMetadata }, known_sandbox_ids: ['cleanup-owned'], kill_attempted_ids: [], ...extra,
  } });
  const cleanupFixture = async (t, mode = 'normal', items = [cleanupItem()]) => {
    // Shared temporary root: never follow or replace a pre-existing path, and
    // keep synthetic state private to the disposable test worker's UID.
    await writeFile(cleanupFile, JSON.stringify({ mode, items }), { flag: 'wx', mode: 0o600 });
    t.after(() => rm(cleanupFile, { force: true }));
  };
  test('cleanup-only worker has closed detached scope and no allocation, execution or lease capability', async (t) => {
    await cleanupFixture(t);
    const original = await readFile(cleanupFile, 'utf8');
    await assert.rejects(cleanupFixture(t, 'must-not-overwrite'), { code: 'EEXIST' });
    assert.equal(await readFile(cleanupFile, 'utf8'), original);
    const request = await cleanupOptions();
    const boundary = createE2BRuntimeSdkProcessBoundary(request);
    t.after(() => boundary.close());
    request.cleanupScope.template_id = 'changed-after-snapshot';
    request.cleanupScope.metadata['agoragentic.risk_fork.run_hash'] = sha256Ref('changed');
    request.cleanupScope.known_sandbox_ids.push('cleanup-injected');
    const { module: { Sandbox } } = await boundary.load(await boundary.inspect());
    assert.deepEqual(Object.keys(Sandbox).sort(), ['getInfo', 'kill', 'listExact']);
    assert.equal(Object.isFrozen(Sandbox), true);
    assert.equal(isE2BRuntimeSdkProcessSandboxClass(Sandbox), false);
    const before = await effects();
    await assert.rejects(Sandbox.getInfo('cleanup-injected'), { code: 'E2B_SDK_PROCESS_NOT_ENTERED' });
    await assert.rejects(Sandbox.listExact({ query: {} }), TypeError);
    assert.deepEqual(await effects(), before);
    assert.equal((await Sandbox.getInfo('cleanup-owned')).templateId, 'synthetic-cleanup');
    assert.deepEqual(await Sandbox.listExact(), [cleanupItem()]);
    assert.ok((await effects()).includes(`cleanup:query:${JSON.stringify({ state: ['running', 'paused'], metadata: cleanupMetadata })}`));
    assert.equal(await Sandbox.kill('cleanup-owned'), true);
    await assert.rejects(Sandbox.getInfo('cleanup-owned'), { name: 'SandboxNotFoundError' });
    await assert.rejects(Sandbox.kill('cleanup-owned'), { code: 'E2B_SDK_PROCESS_NOT_ENTERED' });
    assert.deepEqual(await Sandbox.listExact(), []);
    assert.equal((await boundary.close()).provider_cleanup_verified, false);
  });
  test('cleanup checks exact SDK closure before import and authenticates scope echo', async () => {
    const wrong = await cleanupOptions({ sdk_integrity_hash: sha256Ref('wrong') });
    const before = await effects();
    const boundary = createE2BRuntimeSdkProcessBoundary(wrong);
    try { await assert.rejects(boundary.inspect()); assert.deepEqual(await effects(), before); }
    finally { await boundary.close(); }
    const childProcess = createRequire(import.meta.url)('node:child_process');
    const original = childProcess.spawn;
    const pinned = createE2BRuntimeSdkProcessBoundary(await cleanupOptions());
    childProcess.spawn = (...args) => {
      const child = original(...args); const on = child.stdout.on;
      child.stdout.on = function (event, listener) {
        if (event !== 'data') return on.call(this, event, listener);
        let buffer = '';
        return on.call(this, event, (chunk) => {
          buffer += chunk.toString('utf8');
          for (let end; (end = buffer.indexOf('\n')) >= 0;) {
            const frame = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
            if (frame.id === 0 && frame.result) frame.result.cleanupScopeHash = sha256Ref('different scope');
            listener(Buffer.from(`${JSON.stringify(frame)}\n`));
          }
        });
      };
      return child;
    };
    syncBuiltinESMExports();
    try { await assert.rejects(pinned.inspect()); assert.deepEqual(await effects(), before); }
    finally { childProcess.spawn = original; syncBuiltinESMExports(); await pinned.close(); }
  });
  test('cleanup dispatcher independently denies forbidden wire operations before SDK entry', async (t) => {
    await cleanupFixture(t);
    const childProcess = createRequire(import.meta.url)('node:child_process');
    const original = childProcess.spawn;
    let injected;
    childProcess.spawn = (...args) => {
      const child = original(...args); const write = child.stdin.write;
      child.stdin.write = function (bytes, ...rest) {
        const frame = JSON.parse(bytes.toString());
        if (frame.id > 0 && frame.operation === 'kill') { frame.operation = injected; frame.args = { template: 'normal', options: {}, requestTimeoutMs: 500 }; }
        return write.call(this, `${JSON.stringify(frame)}\n`, ...rest);
      };
      return child;
    };
    syncBuiltinESMExports();
    let boundary;
    try {
      const openedCleanup = await opened(t, await cleanupOptions());
      boundary = openedCleanup.boundary;
      const { Sandbox } = openedCleanup;
      const before = await effects();
      for (const forbidden of ['create', 'set_timeout', 'command_run', 'write_begin', 'list_open', 'read_open']) {
        injected = forbidden;
        await assert.rejects(Sandbox.kill('cleanup-owned'), { code: 'E2B_SDK_PROCESS_NOT_ENTERED' });
      }
      assert.deepEqual(await effects(), before, 'worker restriction, not facade shape, prevents effects');
    } finally { childProcess.spawn = original; syncBuiltinESMExports(); await boundary?.close(); }
  });
  test('cleanup duplicate concurrent kill is reserved before fresh getInfo', async (t) => {
    await cleanupFixture(t, 'slow-info');
    const { Sandbox } = await opened(t, await cleanupOptions());
    const start = (await effects()).length;
    const results = await Promise.allSettled([Sandbox.kill('cleanup-owned'), Sandbox.kill('cleanup-owned')]);
    assert.equal(results.filter((value) => value.status === 'fulfilled' && value.value === true).length, 1);
    assert.equal(results.filter((value) => value.status === 'rejected').length, 1);
    assert.deepEqual((await effects()).slice(start), ['cleanup:info:cleanup-owned', 'cleanup:kill:cleanup-owned']);
  });
  test('cleanup previously attempted IDs remain inspection-only', async (t) => {
    await cleanupFixture(t);
    const { Sandbox } = await opened(t, await cleanupOptions({ kill_attempted_ids: ['cleanup-owned'] }));
    await Sandbox.getInfo('cleanup-owned');
    const before = await effects();
    await assert.rejects(Sandbox.kill('cleanup-owned'), { code: 'E2B_SDK_PROCESS_NOT_ENTERED' });
    assert.deepEqual(await effects(), before);
  });
  test('cleanup discovers new IDs only from a complete exact listing', async (t) => {
    await cleanupFixture(t, 'normal', [cleanupItem('cleanup-discovered')]);
    const { Sandbox } = await opened(t, await cleanupOptions({ known_sandbox_ids: [] }));
    await assert.rejects(Sandbox.kill('cleanup-discovered'), { code: 'E2B_SDK_PROCESS_NOT_ENTERED' });
    assert.deepEqual(await Sandbox.listExact(), [cleanupItem('cleanup-discovered')]);
    assert.equal(await Sandbox.kill('cleanup-discovered'), true);
  });
  for (const variant of ['template', 'metadata', 'missing', 'alias']) {
    test(`cleanup ${variant} mismatch cannot authorize kill from seeded IDs`, async (t) => {
      const item = cleanupItem();
      if (variant === 'template') item.templateId = 'other-template';
      if (variant === 'metadata') item.metadata['agoragentic.risk_fork.run_hash'] = sha256Ref('other-run');
      if (variant === 'alias') item.sandboxID = 'other-id';
      await cleanupFixture(t, 'normal', variant === 'missing' ? [] : [item]);
      const { Sandbox, module, boundary } = await opened(t, await cleanupOptions());
      const start = (await effects()).length;
      await assert.rejects(Sandbox.kill('cleanup-owned'), (error) => {
        assert.equal(error instanceof module.SandboxNotFoundError, false, 'pre-kill observation is not a successful kill or absence receipt');
        return error.provider_outcome === 'unknown';
      });
      assert.equal((await effects()).slice(start).some((value) => value.startsWith('cleanup:kill:')), false);
      assert.equal(boundary.metrics().provider_cleanup_verified, false);
    });
  }
  for (const mode of ['kill-false', 'kill-error', 'expired-info']) {
    test(`cleanup ${mode} preserves unknown outcome without retry or deadline extension`, async (t) => {
      await cleanupFixture(t, mode);
      const { Sandbox, boundary } = await opened(t, { ...await cleanupOptions(), ...(mode === 'expired-info' ? { lifetimeMs: 1_000 } : {}) });
      const start = (await effects()).length;
      if (mode === 'kill-false') assert.equal(await Sandbox.kill('cleanup-owned'), false);
      else await assert.rejects(Sandbox.kill('cleanup-owned'), { provider_outcome: 'unknown' });
      await assert.rejects(Sandbox.kill('cleanup-owned'));
      assert.equal((await effects()).slice(start).filter((value) => value === 'cleanup:kill:cleanup-owned').length, mode === 'expired-info' ? 0 : 1);
      assert.equal((await boundary.close()).provider_cleanup_verified, false);
    });
  }
  for (const scenario of ['wrong-scope', 'duplicate', 'page-limit', 'item-limit']) {
    test(`cleanup ${scenario} listing fails rather than reporting complete absence`, async (t) => {
      const items = scenario === 'page-limit' ? [] : scenario === 'item-limit'
        ? Array.from({ length: 1_000 }, (_, i) => cleanupItem(`cleanup-${i}`))
        : [cleanupItem('cleanup-discovered')];
      if (scenario === 'wrong-scope') items[0].metadata['agoragentic.risk_fork.run_hash'] = sha256Ref('wrong');
      if (scenario === 'duplicate') items.push(items[0]);
      await cleanupFixture(t, ['page-limit', 'item-limit'].includes(scenario) ? 'unbounded-pages' : 'normal', items);
      const { Sandbox } = await opened(t, await cleanupOptions({ known_sandbox_ids: [] }));
      await assert.rejects(Sandbox.listExact(), { provider_outcome: 'unknown' });
      const before = await effects();
      await assert.rejects(Sandbox.kill('cleanup-discovered'), { code: 'E2B_SDK_PROCESS_NOT_ENTERED' });
      assert.deepEqual(await effects(), before, 'incomplete discoveries grant no ID capability');
    });
  }
  let workspaceInspectionTail = Promise.resolve();
  const inspectInStateHome = async (stateHome, source, maxBytes = 32 * 1024 * 1024) => {
    let release;
    const predecessor = workspaceInspectionTail;
    workspaceInspectionTail = new Promise((resolve) => { release = resolve; });
    await predecessor;
    try {
      process.env.XDG_STATE_HOME = stateHome;
      await mkdir(path.join(stateHome, 'agoragentic-risk-fork', 'standalone'), { recursive: true, mode: 0o700 });
      return await inspectLocalWorkspace({ source_workspace: source, max_bytes: maxBytes });
    } finally {
      release();
    }
  };
  const adapterFixture = async (t, Sandbox, { fileBytes = [['input.txt', Buffer.from('synthetic bounded input\\n')],], maxBytes = 64 * 1024 * 1024 } = {}) => {
    const root = await mkdtemp('/tmp/risk-fork-sdk-process-adapter-');
    const stateHome = '/tmp/risk-fork-sdk-process-shared-state';
    process.env.XDG_STATE_HOME = stateHome;
    await mkdir(path.join(stateHome, 'agoragentic-risk-fork', 'standalone'), { recursive: true, mode: 0o700 });
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = path.join(root, 'source'); await mkdir(source);
    for (const [name, bytes] of fileBytes) {
      const target = path.join(source, name); await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, bytes);
    }
    const { workspace_digest: digest } = await inspectInStateHome(stateHome, source, maxBytes);
    const hash = sha256Ref; const now = new Date();
    const capsule = createSavepointCapsule({
      created_at: now, expires_at: new Date(now.getTime() + 60_000),
      parent: { agent_id: 'synthetic-parent', session_id: 'synthetic-session', state_hash: hash('parent'), lineage_ref: 'lineage:synthetic', lineage_hash: hash('lineage') },
      agent_configuration: { model_version_hash: hash('model'), system_instruction_hash: hash('system'), tool_manifest_hash: hash('tools') },
      checkpoint: { goal_ref: 'goal:synthetic', goal_hash: hash('goal'), task_graph_ref: 'graph:synthetic', task_graph_hash: hash('graph') },
      memory_roots: [], workspace: { snapshot_ref: 'workspace:synthetic', digest },
      governance: { policy_ref: 'policy:synthetic', policy_version: '1', policy_hash: hash('policy'), mandate_ref: 'mandate:synthetic', mandate_version: '1', mandate_hash: hash('mandate'), budget_policy_ref: 'budget:synthetic', budget_version: '1', budget_hash: hash('budget'), epoch: 'epoch:synthetic' },
      receipt_chain_head: hash('receipts'), proposed_interaction: { mcp_server_ref: 'mcp:synthetic', mcp_server_origin: 'https://synthetic.invalid/', mcp_method: 'tools/call', tool_name: 'synthetic_tool', effective_arguments_hash: hash({}), target_ref: 'target:synthetic' },
      execution_authorization: { ref: 'authorization:synthetic', hash: hash('authorization') },
      allowed_commit_types: ['TYPED_RESULT'], authorized_result_schema_hash: hash({ type: 'object', additionalProperties: false }), runtime_snapshot: { mode: 'none' },
    });
    const bootstrap = hash('synthetic-bootstrap'), runner = hash('synthetic-runner');
    const adapter = new E2BRiskForkAdapter({ SandboxClass: Sandbox, offlineConformance: true, maxBytes,
      cleanTemplateId: 'normal', cleanTemplateHash: hash('template'), cleanTemplateProvenanceHash: hash('provenance'),
      workspaceExportDirectory: path.join(root, 'exports'), cleanupJournalDirectory: path.join(root, 'journal'),
      trustedBootstrapArtifactHash: bootstrap, trustedRunnerArtifactHash: runner,
      verifyAuthorityFreeSource: async (request) => ({
        schema: 'agoragentic.risk-fork.authority-free-source-attestation.v1', status: 'verified', request_hash: request.request_hash,
        evidence_ref: 'attestation:synthetic', evidence_hash: hash('synthetic'), workspace_digest: request.workspace_digest,
        workspace_manifest_hash: request.workspace_manifest_hash, trusted_bootstrap_artifact_hash: bootstrap, trusted_runner_artifact_hash: runner,
        claims: Object.fromEntries(['authority_free', 'credentials_absent', 'wallet_material_absent', 'execution_authority_absent', 'workspace_manifest_verified', 'immutable_export_verified', 'trusted_runtime_artifacts_verified'].map((key) => [key, true])),
      }),
    });
    const savepoint = await adapter.createSavepoint({ capsule, source_workspace: source });
    const request = { savepoint_ref: savepoint.savepoint_ref,
      fork_identity: createForkIdentity({ parent_agent_id: capsule.parent.agent_id, parent_session_id: capsule.parent.session_id, issued_at: now }),
      network_policy: { mode: 'blocked', allowlist: [] }, ttl_ms: 30_000 };
    return { root, source, adapter, request };
  };
  test('fresh SDK worker ignores parent CJS/ESM preloads and ambient environment', async (t) => {
    globalThis.syntheticSdkPoison = true;
    process.env.SYNTHETIC_PROVIDER_KEY_SENTINEL = 'not-a-real-key';
    process.env.NODE_OPTIONS = '--import=/not-forwarded.mjs';
    const entry = path.join(options.packageDirectory, 'dist/index.js');
    const require = createRequire(import.meta.url);
    require(entry).Sandbox.create = () => { throw new Error('poisoned parent module'); };
    await import(pathToFileURL(entry).href);
    const { Sandbox } = await opened(t);
    const child = await Sandbox.create('normal', {});
    const info = await Sandbox.getInfo(child.sandboxId);
    assert.notEqual(Number(info.metadata.pid), process.pid);
    assert.equal(info.metadata.revision, 'fresh');
    assert.equal(info.metadata.poisoned, 'false');
    assert.deepEqual(JSON.parse(info.metadata.envKeys), []);
    const flags = JSON.parse(info.metadata.execArgv);
    assert.equal(flags.some((value) => value.startsWith('--import') || value.startsWith('--require') || value.startsWith('--loader')), false);
    assert.equal(`sha256:${createHash('sha256').update(flags[flags.indexOf('--eval') + 1], 'utf8').digest('hex')}`,
      options.workerSourceHash, 'pin covers actual Node eval bytes, not a formatted copy');
    assert.equal(await child.kill(), true);
  });
  test('worker code is captured once before inspection rather than regenerated at spawn', async () => {
    const boundary = createE2BRuntimeSdkProcessBoundary(options);
    const original = Function.prototype.toString;
    Function.prototype.toString = function () {
      const text = original.call(this);
      return this.name === 'sdkProcessMain' ? `${text}\n/* synthetic later serialization drift */` : text;
    };
    try { assert.equal((await boundary.inspect()).version, '2.64.0'); }
    finally { Function.prototype.toString = original; await boundary.close(); }
  });
  test('changed actual eval bytes are refused before runtime or SDK import', async () => {
    // Keyless, network-disabled diagnostic transport fault; no production seam.
    const childProcess = createRequire(import.meta.url)('node:child_process');
    const original = childProcess.spawn;
    const trap = path.join(directory, 'runtime-import-trap.mjs');
    const boundary = createE2BRuntimeSdkProcessBoundary({ ...options,
      runtimeArtifactPath: trap, runtimeArtifactHash: await sha(trap) });
    const before = await effects();
    childProcess.spawn = (command, args, spawnOptions) => {
      const changed = [...args]; const index = changed.indexOf('--eval');
      assert.ok(index >= 0);
      changed[index + 1] += '\n// synthetic changed transport payload';
      return original(command, changed, spawnOptions);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(boundary.inspect());
      assert.equal(boundary.metrics().process_starts, 1);
      assert.deepEqual(await effects(), before, 'refusal must precede both import traps');
    } finally {
      childProcess.spawn = original; syncBuiltinESMExports();
      assert.equal((await boundary.close()).sdk_process_terminated, true);
    }
  });
  test('parent rejects a mismatched worker hash in the private startup frame', async () => {
    const childProcess = createRequire(import.meta.url)('node:child_process');
    const original = childProcess.spawn;
    const boundary = createE2BRuntimeSdkProcessBoundary(options);
    const before = await effects();
    childProcess.spawn = (...args) => {
      const child = original(...args); const on = child.stdout.on;
      child.stdout.on = function (event, listener) {
        if (event !== 'data') return on.call(this, event, listener);
        let buffer = '';
        return on.call(this, event, (chunk) => {
          buffer += chunk.toString('utf8');
          for (let end; (end = buffer.indexOf('\n')) >= 0;) {
            const frame = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
            if (frame.id === 0 && frame.result) frame.result.workerSourceHash = `sha256:${'0'.repeat(64)}`;
            listener(Buffer.from(`${JSON.stringify(frame)}\n`));
          }
        });
      };
      return child;
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(boundary.inspect());
      assert.deepEqual(await effects(), before, 'startup mismatch cannot reach provider SDK load');
    } finally {
      childProcess.spawn = original; syncBuiltinESMExports();
      assert.equal((await boundary.close()).sdk_process_terminated, true);
    }
  });
  test('chunked binary transport, streaming and real typed absence mappings', async (t) => {
    const { Sandbox, module } = await opened(t);
    assert.equal(typeof module.SandboxNotFoundError, 'function');
    assert.equal(typeof module.FileNotFoundError, 'function');
    assert.equal(Object.isFrozen(module), true);
    assert.equal(Object.isFrozen(module.SandboxNotFoundError), true);
    assert.equal(Object.isFrozen(module.FileNotFoundError), true);
    const child = await Sandbox.create('normal', {});
    const data = Buffer.alloc(192 * 1024 + 11, 159);
    await child.files.write('/data', data);
    const chunks = []; const reader = (await child.files.read('/data', { format: 'stream' })).getReader();
    for (;;) { const next = await reader.read(); if (next.done) break; assert.ok(next.value.length <= 64 * 1024); chunks.push(next.value); }
    assert.deepEqual(Buffer.concat(chunks), data);
    await child.files.remove('/data');
    await assert.rejects(child.files.read('/data', { format: 'stream' }), (error) =>
      error instanceof module.FileNotFoundError
      && error.name === 'FileNotFoundError' && error.code === 'ENOENT');
    await assert.rejects(child.files.remove('/data'), (error) =>
      error instanceof module.FileNotFoundError);
    const command = await child.commands.run('normal', { timeoutMs: 1_000 });
    assert.equal(command.stdout, 'fresh');
    await child.setTimeout(1_000);
    assert.equal(await child.kill(), true);
    await assert.rejects(Sandbox.getInfo(child.sandboxId), (error) =>
      error instanceof module.SandboxNotFoundError
      && error.name === 'SandboxNotFoundError' && error.code === 'SANDBOX_NOT_FOUND'
      && error.provider_outcome === 'unknown' && error.production_qualified === false);
  });
  test('absence classes are worker-scoped and forged or wrong-operation errors stay unknown', async (t) => {
    const first = await opened(t);
    const second = await opened(t);
    const { Sandbox, module } = first;
    assert.notEqual(module.SandboxNotFoundError, second.module.SandboxNotFoundError);
    assert.notEqual(module.FileNotFoundError, second.module.FileNotFoundError);
    await assert.rejects(Sandbox.getInfo('synthetic-absent'), (error) =>
      error instanceof module.SandboxNotFoundError
      && !(error instanceof second.module.SandboxNotFoundError));
    const child = await Sandbox.create('normal', {});
    const unknown = (error) => {
      assert.equal(error instanceof module.SandboxNotFoundError, false);
      assert.equal(error instanceof module.FileNotFoundError, false);
      assert.equal(error.code, 'E2B_SDK_PROCESS_OUTCOME_UNKNOWN');
      assert.equal(error.provider_outcome, 'unknown');
      assert.equal(error.production_qualified, false);
      assert.doesNotMatch(error.message, /synthetic private|wrong operation/);
      assert.doesNotMatch(error.stack, /synthetic private|wrong operation/);
      return true;
    };
    for (const id of ['forged-sandbox-absence', 'wrong-sandbox-absence']) {
      await assert.rejects(Sandbox.getInfo(id), unknown);
    }
    for (const target of ['/forged-file-absence', '/wrong-file-absence']) {
      await assert.rejects(child.files.read(target, { format: 'stream' }), unknown);
    }
    await child.kill();
  });
  test('typed SDK absence thrown by create remains unknown, retires the worker and never replays', async (t) => {
    const { boundary, Sandbox, module } = await opened(t);
    const before = (await effects()).filter((value) => value === 'create').length;
    await assert.rejects(Sandbox.create('typed-absence-create', {}), (error) => {
      assert.equal(error instanceof module.SandboxNotFoundError, false);
      assert.equal(error.code, 'E2B_SDK_PROCESS_OUTCOME_UNKNOWN');
      assert.equal(error.provider_outcome, 'unknown');
      assert.doesNotMatch(error.message, /synthetic private/);
      assert.doesNotMatch(error.stack, /synthetic private/);
      return true;
    });
    assert.equal(boundary.metrics().effectful_outcomes_unknown, 1);
    assert.equal(boundary.metrics().sdk_process_retired, true);
    await assert.rejects(Sandbox.create('normal', {}));
    assert.equal((await effects()).filter((value) => value === 'create').length, before + 1);
  });
  test('lifecycle and paginator calls forward bounded request deadlines without serializing signals', async (t) => {
    const { boundary, Sandbox } = await opened(t);
    const controller = new AbortController();
    const child = await Sandbox.create('request-options', { requestTimeoutMs: 800, signal: controller.signal });
    await Sandbox.getInfo(child.sandboxId, { requestTimeoutMs: 700, signal: controller.signal });
    await child.setTimeout(1_000, { requestTimeoutMs: 600, signal: controller.signal });
    const paginator = Sandbox.list({ query: { metadata: { transport: 'probe' } }, requestTimeoutMs: 500, signal: controller.signal });
    assert.equal((await paginator.nextItems({ requestTimeoutMs: 400 })).length, 1);
    await paginator.close();
    await Sandbox.getInfo(child.sandboxId, { requestTimeoutMs: 600_000 });
    assert.equal(await child.kill({ requestTimeoutMs: 300, signal: controller.signal }), true);
    const second = await Sandbox.create('request-options', { requestTimeoutMs: 800 });
    assert.equal(await Sandbox.kill(second.sandboxId, { requestTimeoutMs: 200, signal: controller.signal }), true);
    const recorded = await effects();
    for (const entry of ['request:create:800', 'request:info:700', 'request:set_timeout:600',
      'request:list:400', 'request:page:400', 'request:info:2000', 'request:kill:300', 'request:kill:200']) {
      assert.ok(recorded.includes(entry), `missing actual SDK observation ${entry}`);
    }
    controller.abort();
    assert.equal(boundary.metrics().sdk_process_retired, false, 'settled calls detach cancellation listeners');
    await assert.rejects(child.setTimeout(1_000), { code: 'E2B_SDK_PROCESS_NOT_ENTERED' });
  });
  test('pre-aborted and malformed transport options never dispatch or retire a healthy worker', async (t) => {
    const { boundary, Sandbox } = await opened(t);
    const child = await Sandbox.create('normal', {});
    const controller = new AbortController(); controller.abort();
    const request = { signal: controller.signal, requestTimeoutMs: 100 };
    const before = boundary.metrics().requests_started;
    const recorded = await effects();
    for (const operation of [
      () => Sandbox.create('normal', request), () => Sandbox.getInfo(child.sandboxId, request),
      () => Sandbox.kill(child.sandboxId, request), () => child.kill(request),
      () => child.setTimeout(1_000, request),
      () => Sandbox.list({ query: { metadata: {} }, ...request }).nextItems(),
    ]) await assert.rejects(async () => operation());
    for (const requestOptions of [{ requestTimeoutMs: 0 }, { requestTimeoutMs: 600_001 },
      { signal: {} }, { apiKey: 'synthetic-not-a-key' }]) {
      await assert.rejects(Sandbox.getInfo(child.sandboxId, requestOptions), TypeError);
      await assert.rejects(child.kill(requestOptions), TypeError);
    }
    assert.throws(() => Sandbox.list({ query: {}, apiKey: 'synthetic-not-a-key' }), TypeError);
    assert.equal(boundary.metrics().requests_started, before);
    assert.equal(boundary.metrics().sdk_process_retired, false);
    assert.deepEqual(await effects(), recorded);
    await child.kill();
  });
  test('pagination keeps per-page budgets and allows bounded local close after base cancellation', async (t) => {
    const { boundary, Sandbox } = await opened(t);
    const child = await Sandbox.create('normal', {});
    const controller = new AbortController();
    const paginator = Sandbox.list({ query: { metadata: { cursor: 'abandon' } },
      requestTimeoutMs: 250, signal: controller.signal });
    assert.equal((await paginator.nextItems()).length, 1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await paginator.nextItems()).length, 1, 'SDK request timeout is per page, not paginator age');
    controller.abort();
    const before = boundary.metrics().requests_started;
    await assert.rejects(paginator.nextItems());
    assert.equal(boundary.metrics().requests_started, before, 'cancelled base cannot dispatch a later page');
    assert.equal(boundary.metrics().sdk_process_retired, false);
    await paginator.close({ requestTimeoutMs: 250 });
    assert.equal(paginator.hasNext, false);
    assert.equal(boundary.metrics().requests_started, before + 1, 'explicit cleanup releases only the private cursor');
    await child.kill();
  });
  for (const operation of ['create', 'set_timeout', 'info', 'page', 'page-override']) {
    test(`in-flight ${operation} cancellation retires the worker without replay or cleanup claims`, async (t) => {
      const { boundary, Sandbox } = await opened(t);
      const child = operation === 'set_timeout' ? await Sandbox.create('hang-timeout', {}) : null;
      const controller = new AbortController();
      const request = { signal: controller.signal, requestTimeoutMs: 2_000 };
      const start = (await effects()).length;
      const pending = operation === 'create' ? Sandbox.create('hang', request)
        : operation === 'set_timeout' ? child.setTimeout(1_000, request)
          : operation === 'info' ? Sandbox.getInfo('hang-info', request)
            : Sandbox.list({ query: { metadata: { transport: 'hang' } }, ...request,
              signal: operation === 'page-override' ? new AbortController().signal : controller.signal,
            }).nextItems({ requestTimeoutMs: 1_900, ...(operation === 'page-override' ? { signal: controller.signal } : {}) });
      const rejected = assert.rejects(pending, { code: 'E2B_SDK_PROCESS_OUTCOME_UNKNOWN', provider_outcome: 'unknown' });
      // Observe an early negative-candidate assertion failure while awaiting
      // the entry marker; the awaited assertion below still must pass.
      void rejected.catch(() => {});
      const effect = { create: 'create', set_timeout: 'set_timeout', info: 'request:info:entered', page: 'request:page:entered', 'page-override': 'request:page:entered' }[operation];
      await waitForEffect(effect, start);
      const began = performance.now(); controller.abort(); await rejected;
      assert.ok(performance.now() - began < 1_000, 'abort must not wait for the two-second request deadline');
      assert.equal(boundary.metrics().sdk_process_retired, true);
      assert.equal(boundary.metrics().effectful_outcomes_unknown, ['create', 'set_timeout'].includes(operation) ? 1 : 0);
      const after = await effects();
      await assert.rejects(Sandbox.create('normal', {}));
      assert.deepEqual(await effects(), after, 'retired worker cannot replay allocation');
      assert.equal((await boundary.close()).provider_cleanup_verified, false);
    });
  }
  test('per-call request timeout is enforced even when the SDK never settles', async (t) => {
    const { boundary, Sandbox } = await opened(t);
    const began = performance.now();
    await assert.rejects(Sandbox.getInfo('hang-info', { requestTimeoutMs: 80 }));
    assert.ok(performance.now() - began < 1_500, 'per-call bound must precede the two-second default');
    assert.equal(boundary.metrics().request_deadlines_exceeded, 1);
    assert.equal(boundary.metrics().sdk_process_retired, true);
  });
  test('abort while files.read is still opening retires the worker before its default deadline', async (t) => {
    const { boundary, Sandbox } = await opened(t);
    const child = await Sandbox.create('normal', {});
    const controller = new AbortController();
    const start = (await effects()).length;
    const rejected = assert.rejects(child.files.read('/hang-open', { format: 'stream', signal: controller.signal }));
    void rejected.catch(() => {});
    await waitForEffect('read_open:entered', start);
    const began = performance.now(); controller.abort(); await rejected;
    assert.ok(performance.now() - began < 1_000);
    assert.equal(boundary.metrics().sdk_process_retired, true);
    assert.equal(boundary.metrics().effectful_outcomes_unknown, 0);
    assert.equal((await boundary.close()).provider_cleanup_verified, false);
  });
  test('actual worker capacity rejects the 33rd create before SDK entry and recovers after release', async (t) => {
    const { boundary, Sandbox } = await opened(t, { lifetimeMs: 30_000 });
    const children = [];
    try {
      for (let count = 0; count < 32; count += 1) {
        children.push(await Sandbox.create('normal', {}));
      }
      const before = boundary.metrics();
      let preEntryError;
      await assert.rejects(Sandbox.create('normal', {}), (error) => {
        preEntryError = error;
        return error.code === 'E2B_SDK_PROCESS_NOT_ENTERED';
      });
      assert.equal(isE2BRuntimeSdkProcessSandboxClass(Sandbox), true);
      assert.equal(isE2BRuntimeSdkProcessPreEntryFailure(preEntryError, Sandbox), true);
      assert.equal(isE2BRuntimeSdkProcessPreEntryFailure(new Error(preEntryError.message), Sandbox), false);
      assert.equal(isE2BRuntimeSdkProcessPreEntryFailure(preEntryError, new Proxy(Sandbox, {})), false);
      const secondScope = await opened(t);
      assert.equal(isE2BRuntimeSdkProcessSandboxClass(secondScope.Sandbox), true);
      assert.equal(isE2BRuntimeSdkProcessPreEntryFailure(preEntryError, secondScope.Sandbox), false);
      const rejected = boundary.metrics();
      assert.equal(
        rejected.requests_rejected_before_sdk,
        before.requests_rejected_before_sdk + 1,
      );
      assert.equal(
        rejected.effectful_outcomes_unknown,
        before.effectful_outcomes_unknown,
        'pre-entry capacity rejection is not an ambiguous provider effect',
      );
      assert.equal(await children.shift().kill(), true);
      const recovered = await Sandbox.create('normal', {});
      assert.ok(recovered.sandboxId, 'a later allocation is possible after release');
      children.push(recovered);
    } finally {
      for (const child of children) await child.kill().catch(() => {});
    }
  });
  test('adapter preserves a reusable savepoint across authenticated pre-entry capacity rejection', async (t) => {
    const { boundary, Sandbox } = await opened(t, { lifetimeMs: 30_000 });
    const fixture = await adapterFixture(t, Sandbox);
    const held = [];
    try {
      for (let count = 0; count < 32; count += 1) held.push(await Sandbox.create('normal', {}));
      const effectsBefore = (await effects()).filter((value) => value === 'create').length;
      const metricsBefore = boundary.metrics();
      let releaseCleanup; let cleanupStarted;
      const cleanupStartedPromise = new Promise((resolve) => { cleanupStarted = resolve; });
      const cleanupGate = new Promise((resolve) => { releaseCleanup = resolve; });
      const originalMarkAbsent = fixture.adapter.cleanupJournal.markSandboxVerifiedAbsent.bind(fixture.adapter.cleanupJournal);
      fixture.adapter.cleanupJournal.markSandboxVerifiedAbsent = async (...args) => {
        cleanupStarted(); await cleanupGate; return originalMarkAbsent(...args);
      };
      const firstAttempt = fixture.adapter.createFork(fixture.request);
      await cleanupStartedPromise;
      await assert.rejects(fixture.adapter.createFork(fixture.request), /one-use|poison|already attempted/);
      releaseCleanup();
      await assert.rejects(firstAttempt, { code: 'E2B_SDK_PROCESS_NOT_ENTERED' });
      fixture.adapter.cleanupJournal.markSandboxVerifiedAbsent = originalMarkAbsent;
      const metricsAfter = boundary.metrics();
      assert.equal(metricsAfter.requests_rejected_before_sdk, metricsBefore.requests_rejected_before_sdk + 1);
      assert.equal(metricsAfter.effectful_outcomes_unknown, metricsBefore.effectful_outcomes_unknown);
      assert.equal((await effects()).filter((value) => value === 'create').length, effectsBefore, 'pre-entry rejection never entered provider create');
      await assert.rejects(fixture.adapter.createFork(fixture.request), { code: 'E2B_SDK_PROCESS_NOT_ENTERED' });
      assert.equal((await effects()).filter((value) => value === 'create').length, effectsBefore);
      assert.equal(await held.shift().kill(), true);
      await assert.rejects(fixture.adapter.createFork(fixture.request), (error) => {
        assert.doesNotMatch(String(error), /one-use|poison|already attempted/);
        return true;
      });
      assert.equal((await effects()).filter((value) => value === 'create').length, effectsBefore + 1, 'retry reached provider create after release');
    } finally {
      for (const child of held) await child.kill().catch(() => {});
      await fixture.adapter.destroySavepoint({ savepoint_ref: fixture.request.savepoint_ref }).catch(() => {});
      await boundary.close();
    }
  });
  test('authenticated process class rejects an oversized individual file before allocation while allowing a bounded aggregate', async (t) => {
    const { boundary, Sandbox } = await opened(t);
    // The immutable export's canonical JSON envelope intentionally has a much
    // smaller serialization ceiling than the 64 MiB workspace budget. Keep
    // the filesystem fixture compact, then use the adapter's owned record to
    // represent the already-recorded 40 MiB file sizes that the process guard
    // must reject before provider create.
    const large = await adapterFixture(t, Sandbox, { maxBytes: 64 * 1024 * 1024 });
    const largeRecord = large.adapter.savepoints.get(large.request.savepoint_ref);
    largeRecord.export_record = { ...largeRecord.export_record, files: [{ ...largeRecord.export_record.files[0], bytes: 40 * 1024 * 1024 }] };
    const effectsBefore = (await effects()).filter((value) => value === 'create').length;
    await assert.rejects(large.adapter.createFork(large.request), /each file must be at most 33554432 bytes/);
    assert.equal((await effects()).filter((value) => value === 'create').length, effectsBefore, 'file-size preflight precedes provider allocation');
    await assert.rejects(large.adapter.createFork(large.request), /each file must be at most 33554432 bytes/);
    await large.adapter.destroySavepoint({ savepoint_ref: large.request.savepoint_ref });
    await rm(large.root, { recursive: true, force: true });
    const small = await adapterFixture(t, Sandbox, { maxBytes: 64 * 1024 * 1024 });
    const smallRecord = small.adapter.savepoints.get(small.request.savepoint_ref);
    const smallFile = { ...smallRecord.export_record.files[0], bytes: 20 * 1024 * 1024 };
    smallRecord.export_record = { ...smallRecord.export_record, files: [smallFile, { ...smallFile, path: 'second.bin', bytes: 20 * 1024 * 1024 }] };
    assert.ok(small.request.savepoint_ref, 'multiple small files within the aggregate budget remain admissible');
    const smallEffectsBefore = (await effects()).filter((value) => value === 'create').length;
    await assert.rejects(small.adapter.createFork(small.request), (error) => {
      assert.doesNotMatch(String(error), /each file must be at most 33554432 bytes/);
      return true;
    });
    assert.equal((await effects()).filter((value) => value === 'create').length, smallEffectsBefore + 1, 'bounded aggregate reached provider create');
    await small.adapter.destroySavepoint({ savepoint_ref: small.request.savepoint_ref });
    await boundary.close();
  });
  test('a real 40 MiB source fails at the existing canonical export ceiling before provider allocation', async (t) => {
    const { boundary, Sandbox } = await opened(t);
    const before = (await effects()).filter((value) => value === 'create').length;
    await assert.rejects(
      adapterFixture(t, Sandbox, { fileBytes: [['large.bin', Buffer.alloc(40 * 1024 * 1024, 7)]], maxBytes: 64 * 1024 * 1024 }),
      /Canonical JSON string is too large/,
    );
    assert.equal((await effects()).filter((value) => value === 'create').length, before);
    await boundary.close();
  });
  test('four 10 MiB files fit the 64 MiB aggregate and reach provider create', async (t) => {
    // Real workspace inspection/export can exceed the small fixtures' 10 s
    // worker lifetime. Keep this positive size case alive through preparation;
    // the shared lifetime, request deadlines and retirement tests stay intact.
    const { boundary, Sandbox } = await opened(t, { lifetimeMs: 60_000 });
    const fixture = await adapterFixture(t, Sandbox, {
      fileBytes: Array.from({ length: 4 }, (_, index) => [`part-${index}.bin`, Buffer.alloc(10 * 1024 * 1024, index + 1)]),
      maxBytes: 64 * 1024 * 1024,
    });
    assert.equal(boundary.metrics().sdk_process_retired, false, 'SDK worker must remain active after large-file preparation');
    const before = (await effects()).filter((value) => value === 'create').length;
    await assert.rejects(fixture.adapter.createFork(fixture.request), (error) => {
      assert.doesNotMatch(String(error), /each file must be at most 33554432 bytes/);
      return true;
    });
    assert.equal((await effects()).filter((value) => value === 'create').length, before + 1);
    await fixture.adapter.destroySavepoint({ savepoint_ref: fixture.request.savepoint_ref }).catch(() => {});
    await boundary.close();
  });
  for (const command of ['throw', 'error', 'oversize', 'exit', 'hang']) {
    test(`effectful command ${command} retires its process, retains unknown outcome and never replays`, async (t) => {
      // Startup verifies the whole immutable SDK closure. Keep the standard
      // setup bound; the command itself still has its exact 500 ms deadline.
      const { boundary, Sandbox } = await opened(t);
      const child = await Sandbox.create('normal', {});
      const before = (await effects()).filter((value) => value === 'command').length;
      await assert.rejects(child.commands.run(command, { timeoutMs: 500 }), /outcome is not established/);
      await assert.rejects(child.commands.run('normal', { timeoutMs: 500 }));
      assert.equal((await effects()).filter((value) => value === 'command').length, before + 1);
      assert.equal(boundary.metrics().effectful_outcomes_unknown, 1);
      assert.equal(boundary.metrics().sdk_process_retired, true);
      assert.equal((await boundary.close()).provider_cleanup_verified, false);
    });
  }
  test('allocation failure is not absence and no second allocation is admitted', async (t) => {
    const { boundary, Sandbox } = await opened(t);
    await assert.rejects(Sandbox.create('throw', {}));
    await assert.rejects(Sandbox.create('normal', {}));
    assert.equal(boundary.metrics().effectful_outcomes_unknown, 1);
  });
  test('failure after file-write effect cannot release a usable SDK capability', async (t) => {
    const { boundary, Sandbox } = await opened(t);
    const child = await Sandbox.create('normal', {});
    await assert.rejects(child.files.write('/throw', 'synthetic text'));
    await assert.rejects(child.files.write('/again', 'synthetic text'));
    assert.equal(boundary.metrics().effectful_outcomes_unknown, 1);
  });
  test('abort cancels an already-pending read and releases its bounded cursor', async (t) => {
    const { boundary, Sandbox } = await opened(t);
    const child = await Sandbox.create('normal', {});
    const controller = new AbortController();
    const reader = (await child.files.read('/hang', { format: 'stream', signal: controller.signal })).getReader();
    const pending = reader.read();
    await new Promise((resolve) => setImmediate(resolve));
    await Sandbox.getInfo(child.sandboxId);
    controller.abort(); await assert.rejects(pending);
    for (let count = 0; count < 10; count += 1) {
      const stream = await child.files.read('/hang', { format: 'stream' }); await stream.cancel();
    }
    assert.equal(boundary.metrics().sdk_process_retired, false);
    assert.ok((await effects()).includes('read_cancel'));
  });
  test('kill during delayed read opening cancels the late stream before cursor registration', async (t) => {
    const { Sandbox } = await opened(t);
    const child = await Sandbox.create('normal', {});
    const opening = child.files.read('/delayed-open', { format: 'stream' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await child.kill(), true);
    await assert.rejects(opening);
    await assert.rejects(child.files.read('/delayed-open', { format: 'stream' }));
    assert.ok((await effects()).includes('delayed_read_cancel'));
  });
  test('provider timeout accepts fifteen minutes, rejects above the twenty-four-hour bound before SDK dispatch', async (t) => {
    const { Sandbox } = await opened(t);
    const child = await Sandbox.create('normal', {});
    await child.setTimeout(15 * 60 * 1_000);
    const before = await effects();
    await assert.rejects(child.setTimeout(24 * 60 * 60 * 1_000 + 1));
    assert.deepEqual(await effects(), before);
  });
  test('SDK worker opens with a lifetime above the former ten-minute cap without waiting for expiry', async (t) => {
    const { boundary } = await opened(t, { lifetimeMs: 10 * 60 * 1_000 + 1 });
    assert.equal(boundary.metrics().process_starts, 1);
  });
  test('concurrent mutations reject before SDK; emergency kill can interrupt a hung command', async (t) => {
    const { boundary, Sandbox } = await opened(t);
    const child = await Sandbox.create('normal', {});
    const command = child.commands.run('hang', { timeoutMs: 1_000 });
    const observed = assert.rejects(command);
    await assert.rejects(child.setTimeout(2_000), { code: 'E2B_SDK_PROCESS_NOT_ENTERED' });
    assert.equal(await child.kill(), true);
    await observed;
    assert.equal(boundary.metrics().requests_rejected_before_sdk, 1);
    assert.equal(boundary.metrics().effectful_outcomes_unknown, 1);
  });
  test('paginator close and killed capability retirement permit bounded repeated use', async (t) => {
    const { Sandbox } = await opened(t, { lifetimeMs: 30_000 });
    for (let count = 0; count < 36; count += 1) {
      const child = await Sandbox.create('normal', {});
      const paginator = Sandbox.list({ query: { state: ['running'], metadata: { cursor: 'abandon' } } });
      assert.equal((await paginator.nextItems()).length, 1); await paginator.close();
      assert.equal(await child.kill(), true);
      await assert.rejects(child.setTimeout(1_000), { code: 'E2B_SDK_PROCESS_NOT_ENTERED' });
    }
  });
  test('late command success after kill intent remains rejected and unknown', async (t) => {
    const { boundary, Sandbox } = await opened(t);
    const child = await Sandbox.create('normal', {});
    const command = child.commands.run('finish-on-kill', { timeoutMs: 1_000 });
    const rejected = assert.rejects(command);
    await new Promise((resolve) => setImmediate(resolve));
    await Sandbox.getInfo(child.sandboxId);
    // Failure of the kill RPC itself may be reported unknown when retirement
    // of the overlapping command wins the race; neither is absence evidence.
    await child.kill().catch(() => {});
    await rejected;
    assert.equal(boundary.metrics().sdk_process_retired, true);
    assert.ok(boundary.metrics().effectful_outcomes_unknown >= 1);
  });
  test('retirement cannot turn a truncated read into successful EOF', async (t) => {
    const { Sandbox } = await opened(t);
    const child = await Sandbox.create('normal', {});
    const reader = (await child.files.read('/truncated', { format: 'stream' })).getReader();
    assert.equal(Buffer.from((await reader.read()).value).toString(), '{"synthetic":true}');
    const pending = reader.read(); const rejected = assert.rejects(pending, { code: 'E2B_SDK_PROCESS_READ_RETIRED' });
    await new Promise((resolve) => setImmediate(resolve)); await Sandbox.getInfo(child.sandboxId);
    assert.equal(await child.kill(), true); await rejected;
  });
  test('direct SDK exit never claims whole-tree cleanup for a detached descendant', async (t) => {
    const { boundary, Sandbox } = await opened(t);
    const child = await Sandbox.create('normal', {});
    const result = await child.commands.run('detached-descendant', { timeoutMs: 1_000 });
    const descendant = Number(result.stdout);
    assert.ok(Number.isSafeInteger(descendant) && descendant > 1);
    const cleanup = await boundary.close();
    assert.equal(cleanup.sdk_process_terminated, true);
    assert.equal(cleanup.sdk_process_tree_cleanup_verified, false);
    // Synthetic child in this disposable no-network/keyless container only.
    // Full container teardown remains the host-owned whole-tree fence.
    process.kill(descendant, 0); process.kill(descendant, 'SIGKILL');
  });
  for (const pin of ['runtimeArtifactHash', 'nodeArtifactHash']) {
    test(`${pin} mismatch fails before SDK load`, async () => {
      const boundary = createE2BRuntimeSdkProcessBoundary({ ...options, [pin]: `sha256:${'a'.repeat(64)}` });
      await assert.rejects(boundary.inspect(), { code: 'E2B_SDK_PROCESS_PROFILE_UNVERIFIED' });
      assert.equal(boundary.metrics().process_starts, 0); await boundary.close();
    });
  }
  test('read-only SDK root does not admit a writable transitive dependency mount', async () => {
    const boundary = createE2BRuntimeSdkProcessBoundary({ ...options, packageDirectory: path.join(directory, 'writable-dependency/node_modules/e2b') });
    await assert.rejects(boundary.inspect());
    assert.equal((await boundary.close()).sdk_process_terminated, true);
  });
  test('read-only mount actually rejects writes to runtime and complete SDK closure', async () => {
    for (const target of [artifact, path.join(options.packageDirectory, 'dist/index.js'),
      path.join(directory, 'main/node_modules/synthetic-sdk-dependency/index.js')]) {
      await assert.rejects(writeFile(target, 'tamper'), (error) => ['EROFS', 'EACCES'].includes(error.code));
    }
  });
  test('actual adapter journals lost allocation and needs fresh recovery plus independent absence', async (t) => {
    const root = await mkdtemp('/tmp/risk-fork-sdk-process-journal-');
    const stateHome = '/tmp/risk-fork-sdk-process-shared-state';
    process.env.XDG_STATE_HOME = stateHome;
    await mkdir(path.join(stateHome, 'agoragentic-risk-fork', 'standalone'), { recursive: true, mode: 0o700 });
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = path.join(root, 'source'); await mkdir(source);
    await writeFile(path.join(source, 'input.txt'), 'synthetic bounded input\n');
    const { workspace_digest: digest } = await inspectInStateHome(stateHome, source);
    const hash = sha256Ref; const now = new Date();
    const capsule = createSavepointCapsule({
      created_at: now, expires_at: new Date(now.getTime() + 60_000),
      parent: { agent_id: 'synthetic-parent', session_id: 'synthetic-session', state_hash: hash('parent'), lineage_ref: 'lineage:synthetic', lineage_hash: hash('lineage') },
      agent_configuration: { model_version_hash: hash('model'), system_instruction_hash: hash('system'), tool_manifest_hash: hash('tools') },
      checkpoint: { goal_ref: 'goal:synthetic', goal_hash: hash('goal'), task_graph_ref: 'graph:synthetic', task_graph_hash: hash('graph') },
      memory_roots: [], workspace: { snapshot_ref: 'workspace:synthetic', digest },
      governance: { policy_ref: 'policy:synthetic', policy_version: '1', policy_hash: hash('policy'), mandate_ref: 'mandate:synthetic', mandate_version: '1', mandate_hash: hash('mandate'), budget_policy_ref: 'budget:synthetic', budget_version: '1', budget_hash: hash('budget'), epoch: 'epoch:synthetic' },
      receipt_chain_head: hash('receipts'), proposed_interaction: { mcp_server_ref: 'mcp:synthetic', mcp_server_origin: 'https://synthetic.invalid/', mcp_method: 'tools/call', tool_name: 'synthetic_tool', effective_arguments_hash: hash({}), target_ref: 'target:synthetic' },
      execution_authorization: { ref: 'authorization:synthetic', hash: hash('authorization') },
      allowed_commit_types: ['TYPED_RESULT'], authorized_result_schema_hash: hash({ type: 'object', additionalProperties: false }), runtime_snapshot: { mode: 'none' },
    });
    const bootstrap = hash('synthetic-bootstrap'), runner = hash('synthetic-runner');
    const adapterOptions = (Sandbox) => ({ SandboxClass: Sandbox, offlineConformance: true,
      cleanTemplateId: 'throw-after-effect', cleanTemplateHash: hash('template'), cleanTemplateProvenanceHash: hash('provenance'),
      workspaceExportDirectory: path.join(root, 'exports'), cleanupJournalDirectory: path.join(root, 'journal'),
      trustedBootstrapArtifactHash: bootstrap, trustedRunnerArtifactHash: runner,
      verifyAuthorityFreeSource: async (request) => ({
        schema: 'agoragentic.risk-fork.authority-free-source-attestation.v1', status: 'verified',
        request_hash: request.request_hash, evidence_ref: 'attestation:synthetic', evidence_hash: hash('synthetic'),
        workspace_digest: request.workspace_digest, workspace_manifest_hash: request.workspace_manifest_hash,
        trusted_bootstrap_artifact_hash: bootstrap, trusted_runner_artifact_hash: runner,
        claims: Object.fromEntries(['authority_free', 'credentials_absent', 'wallet_material_absent', 'execution_authority_absent', 'workspace_manifest_verified', 'immutable_export_verified', 'trusted_runtime_artifacts_verified'].map((key) => [key, true])),
      }),
    });
    const first = await opened(t);
    const adapter = new E2BRiskForkAdapter(adapterOptions(first.Sandbox));
    const savepoint = await adapter.createSavepoint({ capsule, source_workspace: source });
    const request = { savepoint_ref: savepoint.savepoint_ref,
      fork_identity: createForkIdentity({ parent_agent_id: capsule.parent.agent_id, parent_session_id: capsule.parent.session_id, issued_at: now }),
      network_policy: { mode: 'blocked', allowlist: [] }, ttl_ms: 30_000 };
    await assert.rejects(adapter.createFork(request));
    await assert.rejects(adapter.createFork(request), /one-use|poison|already attempted/);
    assert.equal((await first.boundary.close()).provider_cleanup_verified, false);
    const journalName = (await readdir(path.join(root, 'journal'))).find((name) => name.endsWith('.json'));
    const journal = async () => JSON.parse(await readFile(path.join(root, 'journal', journalName), 'utf8'));
    assert.equal((await journal()).sandbox_state, 'unknown');
    assert.equal((await journal()).sandbox_absence_verified, false);
    const second = await opened(t);
    const restarted = new E2BRiskForkAdapter(adapterOptions(second.Sandbox));
    const recovered = await restarted.reconcilePendingCleanup();
    assert.deepEqual(recovered.unresolved, []);
    assert.equal(recovered.reconciled.length, 1);
    assert.equal((await journal()).sandbox_absence_verified, true);
    assert.equal((await journal()).export_absence_verified, true);
    await assert.rejects(readFile('/tmp/risk-fork-sdk-process-synthetic-orphan.json'), { code: 'ENOENT' });
    assert.equal(restarted.qualified, false, 'synthetic recovery is never provider qualification');
  });
}
