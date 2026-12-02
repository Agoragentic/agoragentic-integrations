// Provider-free qualification of the unmodified live CLI/controller route.
// Run only through test-e2b-live-process-linux.sh (read-only, keyless, no network).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { runE2BLiveQualification } from './e2b-live-qualification.mjs';
import { createE2BRuntimeSdkIntegrityVerifier } from '../src/e2b-qualification.mjs';
import { getE2BRuntimeSdkWorkerSourceHash } from '../src/e2b-sdk-process.mjs';
import { sha256Ref } from '../src/canonical.mjs';

const [mode, directory, artifact] = process.argv.slice(2);
if (!['--prepare', '--verify'].includes(mode) || !path.isAbsolute(directory ?? '')
  || mode === '--verify' && !path.isAbsolute(artifact ?? '')
  || process.argv.length !== (mode === '--verify' ? 5 : 4)) {
  throw new Error('Use --prepare ABSOLUTE_FIXTURES or --verify ABSOLUTE_FIXTURES ABSOLUTE_RUNTIME');
}

function syntheticSdk() {
  const fs = require('node:fs');
  const statePath = '/tmp/risk-fork-live-fixture-state.json';
  const events = '/tmp/risk-fork-live-fixture-events.jsonl';
  const writePrivate = (target, bytes, append = false) => {
    let fd;
    try { fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | (append ? fs.constants.O_APPEND : 0));
    }
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600) {
        throw new Error('synthetic state file custody');
      }
      if (!append) fs.ftruncateSync(fd, 0);
      fs.writeFileSync(fd, bytes);
    } finally { fs.closeSync(fd); }
  };
  const log = (op, extra = {}) => writePrivate(events, `${JSON.stringify({ op, pid: process.pid, ...extra })}\n`, true);
  const read = () => fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : { items: [] };
  const save = (value) => writePrivate(statePath, JSON.stringify(value));
  const primaryGone = () => {
    const state = read();
    if (!state.primaryPid || state.primaryPid === process.pid) return false;
    try { process.kill(state.primaryPid, 0); return false; }
    catch (error) { return error.code === 'ESRCH'; }
  };
  if (process.env.E2B_API_KEY !== 'synthetic-no-provider-key') throw new Error('synthetic credential absent');
  log('import');
  class SandboxNotFoundError extends Error {}
  class FileNotFoundError extends Error {}
  class Sandbox {
    static async create(template, options) {
      log('create');
      if (Object.keys(options.envs).length !== 0) throw new Error('child credential leak');
      const info = (sandboxId) => ({ sandboxId, templateId: template, metadata: options.metadata,
        state: 'running', allowInternetAccess: false, network: options.network,
        lifecycle: options.lifecycle, volumeMounts: [], endAt: new Date(Date.now() + options.timeoutMs).toISOString() });
      const items = template === 'live-empty' ? [] : [info('synthetic-live-a')];
      if (template === 'live-duplicate') items.push(info('synthetic-live-b'));
      save({ primaryPid: process.pid, template, items });
      if (template === 'live-hung-create') return new Promise(() => {});
      if (['live-lost-create', 'live-empty', 'live-duplicate'].includes(template)) {
        throw new Error('synthetic response lost after possible allocation');
      }
      return new Sandbox(items[0].sandboxId);
    }
    static async getInfo(id) {
      log('info', { primaryGone: primaryGone() });
      const item = read().items.find((item) => item.sandboxId === id);
      if (!item) throw new SandboxNotFoundError('synthetic absence');
      return item;
    }
    static list() {
      log('list', { primaryGone: primaryGone() });
      let pending = true;
      return { get hasNext() { return pending; }, async nextItems() { pending = false; return read().items; } };
    }
    static async kill(id) {
      log('kill', { id, primaryGone: primaryGone() });
      const state = read(); state.items = state.items.filter((item) => item.sandboxId !== id); save(state);
      return true;
    }
    constructor(id) {
      this.sandboxId = id;
      const files = new Map();
      this.kill = () => { log('instance-kill'); throw new Error('primary instance kill forbidden'); };
      this.setTimeout = async (timeoutMs) => {
        log('lease'); const state = read(); state.items[0].endAt = new Date(Date.now() + timeoutMs).toISOString(); save(state);
      };
      this.files = {
        async write(target, bytes) {
          log('write');
          if (read().template === 'live-hung-write') return new Promise(() => {});
          files.set(target, Buffer.from(bytes).toString('utf8'));
          if (!target.endsWith('.ready')) return;
          const contract = await import('/source/risk-fork/e2b-template/lib/runtime-contract.mjs');
          const { sha256Ref, canonicalize } = await import('/source/risk-fork/src/canonical.mjs');
          const paths = contract.e2bBirthRequestPaths(files.get(target).trim());
          const request = JSON.parse(files.get(paths.request));
          const now = new Date().toISOString();
          const evidence = contract.createBootEvidenceEnvelope({
            observed_at: now, expires_at: new Date(Date.now() + 30_000).toISOString(), boot_nonce: request.birth_nonce,
            boot_id_hash: sha256Ref('synthetic-boot'), entropy_hash: sha256Ref('synthetic-entropy'),
            bootstrap_artifact_hash: sha256Ref('synthetic-bootstrap'), runner_artifact_hash: sha256Ref('synthetic-runner'),
            measurements: { environment_key_count: 0, process_count: 1, socket_count: 0, mount_count: 1, credential_path_count: 0 },
            observation_hashes: Object.fromEntries(['environment_keys_hash', 'processes_hash', 'sockets_hash',
              'mounts_hash', 'credential_paths_hash', 'ipv4_probe_hash', 'ipv6_probe_hash'].map((key) => [key, sha256Ref(key)])),
            claims: Object.fromEntries(contract.BOOT_EVIDENCE_CLAIMS.map((key) => [key, true])),
          });
          files.set(contract.E2B_BOOT_EVIDENCE_PATH, `${canonicalize(evidence)}\n`);
          files.set(paths.attestation, `${canonicalize(contract.createE2BBirthAttestation({ request, bootEvidence: evidence, observed_at: now }))}\n`);
        },
        async read(target) {
          if (!files.has(target)) throw new FileNotFoundError();
          return new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(files.get(target))); controller.close(); } });
        },
      };
    }
  }
  module.exports = { Sandbox, SandboxNotFoundError, FileNotFoundError };
}

if (mode === '--prepare') {
  const sdk = path.join(directory, 'node_modules/e2b');
  await mkdir(path.join(sdk, 'dist'), { recursive: true });
  await writeFile(path.join(sdk, 'package.json'), JSON.stringify({ name: 'e2b', version: '2.64.0', main: 'dist/index.js' }));
  await writeFile(path.join(sdk, 'dist/index.js'), `(${syntheticSdk.toString()})();\n`);
  console.log('SYNTHETIC_LIVE_FIXTURE_PREPARED provider_calls=0');
} else {
  assert.equal(process.platform, 'linux');
  const sha = async (file) => `sha256:${createHash('sha256').update(await readFile(file)).digest('hex')}`;
  const packageDirectory = path.join(directory, 'node_modules/e2b');
  // Inspection reads the closure; it never imports the synthetic SDK in parent.
  const binding = await createE2BRuntimeSdkIntegrityVerifier({ packageDirectory }).inspect();
  const profile = { runtimeHash: await sha(artifact), nodeHash: await sha(process.execPath) };
  const eventsPath = '/tmp/risk-fork-live-fixture-events.jsonl';
  const statePath = '/tmp/risk-fork-live-fixture-state.json';
  const events = async () => (await readFile(eventsPath, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(JSON.parse);
  let ordinal = 0;
  const setup = async (t, template) => {
    await rm(eventsPath, { force: true }); await rm(statePath, { force: true });
    const evidenceDirectory = await mkdtemp('/tmp/risk-fork-live-evidence-');
    t.after(() => rm(evidenceDirectory, { recursive: true, force: true }));
    ordinal++;
    return {
      E2B_API_KEY: 'synthetic-no-provider-key',
      RISK_FORK_E2B_LIVE_QUALIFICATION: '1', AGORAGENTIC_ALLOW_NETWORK_CANARIES: '1',
      AGORAGENTIC_ALLOW_REAL_SPEND: '1', AGORAGENTIC_NO_SPEND: '0', RISK_FORK_E2B_SYNTHETIC_WORKSPACE: '1',
      RISK_FORK_E2B_APPROVAL_REF: `synthetic-approval-${ordinal}`, RISK_FORK_E2B_RUN_REF: `synthetic-run-${ordinal}`,
      RISK_FORK_E2B_PROJECT_REF: 'synthetic-no-provider-project', RISK_FORK_E2B_REGION: 'synthetic-region',
      RISK_FORK_E2B_TEMPLATE_ID: template, RISK_FORK_E2B_EVIDENCE_DIRECTORY: evidenceDirectory,
      RISK_FORK_E2B_TEMPLATE_BUILD_ID_HASH: sha256Ref('synthetic-build'), RISK_FORK_E2B_TEMPLATE_EVIDENCE_HASH: sha256Ref('synthetic-template'),
      RISK_FORK_E2B_TEMPLATE_PROVENANCE_HASH: sha256Ref('synthetic-provenance'), RISK_FORK_E2B_SDK_INTEGRITY_HASH: binding.integrity_hash,
      RISK_FORK_E2B_BOOTSTRAP_ARTIFACT_HASH: sha256Ref('synthetic-bootstrap'), RISK_FORK_E2B_RUNNER_ARTIFACT_HASH: sha256Ref('synthetic-runner'),
      RISK_FORK_E2B_BOOT_GUARD_ARTIFACT_HASH: sha256Ref('synthetic-guard'),
      RISK_FORK_E2B_WORKER_SOURCE_HASH: getE2BRuntimeSdkWorkerSourceHash(), RISK_FORK_E2B_SDK_RUNTIME_ARTIFACT_PATH: artifact,
      RISK_FORK_E2B_SDK_RUNTIME_ARTIFACT_HASH: profile.runtimeHash, RISK_FORK_E2B_NODE_ARTIFACT_HASH: profile.nodeHash,
      RISK_FORK_E2B_SDK_PACKAGE_DIRECTORY: packageDirectory,
      RISK_FORK_E2B_HARD_TTL_MS: '60000', RISK_FORK_E2B_IDLE_TTL_MS: '5000', RISK_FORK_E2B_MAX_EXECUTION_MS: '2000',
      RISK_FORK_E2B_MAX_COST_USD: '0.01',
    };
  };
  const assertWorkersRetired = async () => {
    const observed = await events();
    const imports = observed.filter((event) => event.op === 'import');
    assert.equal(imports.length, 2, 'exactly primary plus one cleanup SDK import');
    assert.equal(new Set(imports.map((event) => event.pid)).size, 2);
    assert.equal(imports.some((event) => event.pid === process.pid), false);
    for (const { pid } of imports) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(observed.filter((event) => event.op === 'create').length, 1);
    assert.equal(observed.some((event) => event.op === 'instance-kill'), false);
    for (const event of observed.filter((event) => ['list', 'kill'].includes(event.op))) {
      assert.equal(event.pid, imports[1].pid); assert.equal(event.primaryGone, true);
    }
    return observed;
  };

  for (const template of ['live-success', 'live-lost-create', 'live-empty', 'live-hung-create', 'live-hung-write']) {
    test(`actual CLI route: ${template}`, { concurrency: false }, async (t) => {
      const env = await setup(t, template);
      if (template.startsWith('live-hung')) {
        env.RISK_FORK_E2B_HARD_TTL_MS = '1000'; env.RISK_FORK_E2B_IDLE_TTL_MS = '1000'; env.RISK_FORK_E2B_MAX_EXECUTION_MS = '100';
      }
      let keyReads = 0;
      Object.defineProperty(env, 'E2B_API_KEY', { get() {
        keyReads++;
        assert.equal(readdirSync(env.RISK_FORK_E2B_EVIDENCE_DIRECTORY).length, 2, 'claims must precede key release');
        return 'synthetic-no-provider-key';
      } });
      const result = await runE2BLiveQualification({ env });
      assert.equal(keyReads, 1, 'credential is captured once after authority claim');
      assert.equal(result.attemptIntent.schema.endsWith('.v2'), true);
      assert.equal(result.attemptIntent.worker_source_hash, env.RISK_FORK_E2B_WORKER_SOURCE_HASH);
      assert.equal(result.evidence.authority_flags.production_activation_granted, false);
      assert.notEqual(result.evidence.status, 'verified');
      assert.equal(result.evidence.observations.observed_cost_usd, null);
      assert.equal(result.evidence.cleanup.absence_verified, template === 'live-empty' ? 'unknown' : 'verified');
      assert.equal(result.evidence.cleanup.kill_requested, template === 'live-empty' ? 'unknown' : 'verified');
      assert.equal(result.evidence.observations.failure_stage, template === 'live-success' ? 'none'
        : template === 'live-hung-write' ? 'birth_handshake' : 'sandbox_create');
      const observed = await assertWorkersRetired();
      assert.equal(observed.filter((event) => event.op === 'kill').length, template === 'live-empty' ? 0 : 1);
      const beforeReplay = JSON.stringify(observed);
      await assert.rejects(runE2BLiveQualification({ env }), { code: 'E2B_LIVE_QUALIFICATION_EVIDENCE_ALREADY_RECORDED' });
      assert.equal(keyReads, 1); assert.equal(JSON.stringify(await events()), beforeReplay);
      const persisted = await readFile(result.attemptIntentPath, 'utf8');
      for (const raw of ['synthetic-no-provider-key', env.RISK_FORK_E2B_RUN_REF, artifact, packageDirectory]) assert.equal(persisted.includes(raw), false);
    });
  }
  test('actual CLI route cleans duplicate allocations once each but refuses evidence', async (t) => {
    const env = await setup(t, 'live-duplicate');
    await assert.rejects(runE2BLiveQualification({ env }), { code: 'E2B_QUALIFICATION_SANDBOX_LIMIT_EXCEEDED' });
    const observed = await assertWorkersRetired();
    assert.deepEqual(observed.filter((event) => event.op === 'kill').map((event) => event.id).sort(), ['synthetic-live-a', 'synthetic-live-b']);
    assert.equal((await readdir(env.RISK_FORK_E2B_EVIDENCE_DIRECTORY)).length, 2);
  });
  for (const pin of ['WORKER_SOURCE_HASH', 'NODE_ARTIFACT_HASH', 'SDK_RUNTIME_ARTIFACT_HASH', 'SDK_INTEGRITY_HASH']) {
    test(`actual CLI route refuses changed ${pin} without SDK import or create`, async (t) => {
      const env = await setup(t, 'live-success'); env[`RISK_FORK_E2B_${pin}`] = sha256Ref('wrong-pin');
      await assert.rejects(runE2BLiveQualification({ env }));
      assert.deepEqual(await events(), []);
      assert.equal((await readdir(env.RISK_FORK_E2B_EVIDENCE_DIRECTORY)).length, 2);
    });
  }
  test('command-line main uses the same pinned worker route', async (t) => {
    const env = await setup(t, 'live-lost-create');
    const child = spawn(process.execPath, ['/source/risk-fork/scripts/e2b-live-qualification.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (data) => { stdout += data; }); child.stderr.on('data', (data) => { stderr += data; });
    const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.equal(exitCode, 0, stderr); const result = JSON.parse(stdout);
    assert.equal(result.production_activation_granted, false); assert.notEqual(result.status, 'qualified');
    await assertWorkersRetired();
  });
}
