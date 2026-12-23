import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import './onboarding-proxy-cases.mjs';

const require = createRequire(import.meta.url);
const { onboard, describe, policyFor } = require('../sdk/node/onboarding.js');
const { profiles } = require('../sdk/node/schema/onboarding-profiles.json');
const command = require.resolve('../sdk/node/agent-os.js');
const identifiers = ['explorer', 'developer', 'repository-maintainer', 'researcher',
  'autonomous-operator', 'marketplace-buyer', 'agent-creator'];

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('SDK, CLI, installer dependencies and onboarding guides agree on the Node minimum', () => {
  for (const folder of ['node', 'agent-os-cli', 'stable/node', 'stable/agent-os-cli']) {
    assert.equal(require('../sdk/' + folder + '/package.json').engines.node, '>=18.0.0', folder);
  }
  const index = require('../integrations.json');
  for (const name of ['node_sdk', 'agent_os_cli']) assert.equal(index.packages[name].min_node, '18');
  const { packages } = require('../sdk/node/schema/onboarding-tools.json');
  for (const name of Object.keys(packages[''].dependencies)) {
    assert.match(packages['node_modules/' + name].engines.node, /^>=18(?:\.0\.0)?$/, name);
  }
  for (const doc of ['README.md', 'docs/ONBOARDING.md', 'docs/FRONT_DOOR_RELEASE_CANDIDATE.md',
    'sdk/node/README.md', 'sdk/agent-os-cli/README.md']) {
    const text = fs.readFileSync(new URL('../' + doc, import.meta.url), 'utf8');
    assert.match(text, /Node\.js 18\.0\.0 or newer/, doc);
  }
  const help = spawnSync(process.execPath, [command, 'onboard', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Node 18\+ with npm/);
});

test('onboarding checks Node before workspace access and requires npm only for full setup', t => {
  const cwd = workspace(t);
  // Exercise the runtime guard even on CI runners with only a current Node installed.
  const program = `
    const assert = require('node:assert/strict');
    const { onboard } = require(process.argv[1]);
    const tools = require(process.argv[2]);
    const unsupported = { code: 'onboard_verification_failed', exitCode: 2, message: /Node 18\\+/ };
    async function check() {
      Object.defineProperty(process.versions, 'node', { value: '17.9.1', configurable: true });
      assert.throws(() => tools.prerequisites(), unsupported);
      for (const flags of [['--auto'], ['--apply'], ['--apply', '--local-only'], ['--check']]) {
        await assert.rejects(onboard(flags, { cwd: () => assert.fail('read workspace') }), unsupported);
      }
      Object.defineProperty(process.versions, 'node', { value: '18.0.0' });
      assert.ok(tools.prerequisites().npm);
      // A standalone Node executable can still show a plan without a bundled npm.
      process.execPath = require('node:path').resolve('standalone', 'bin', 'node');
      assert.equal((await onboard([])).mode, 'preview');
      await assert.rejects(onboard(['--apply', '--offline']), {
        code: 'onboard_verification_failed', message: /Node 18\\+ with npm/,
      });
      await assert.rejects(onboard(['--apply', '--local-only']), { code: 'owner_review_required' });
    }
    check().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const result = spawnSync(process.execPath, ['-e', program, require.resolve('../sdk/node/onboarding.js'),
    require.resolve('../sdk/node/onboarding-tools.js')], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

for (const id of identifiers) {
  test('bounded first task and policy for ' + id, async t => {
    const cwd = workspace(t);
    let calls = 0;
    const result = await onboard(['--auto', '--profile', id], { cwd, fetch() { calls++; } });
    assert.deepEqual(result.profiles, identifiers);
    assert.equal(result.profile, id);
    assert.equal(result.mode, 'preview');
    assert.equal(result.receipt_storage, 'ephemeral');
    assert.equal(result.readiness.host_activation_verified, false);
    assert.equal(result.request.grants_authority, false);
    assert.equal(result.request.authority.max_cost, 0);
    assert.equal(result.discovery.status, 'offline');
    assert.equal(calls, 0);
    assert.deepEqual(fs.readdirSync(cwd), []);
    const { receipts } = result.proof;
    assert.deepEqual(receipts.map(r => r.action), [profiles[id].first, 'scope.request', 'publish']);
    assert.deepEqual(receipts.map(r => r.decision.decision), ['allow', 'ask', 'deny']);
    assert.deepEqual(receipts.map(r => r.outcome), ['completed', 'not_executed', 'not_executed']);
    assert.ok(receipts.every(r => !r.path && r.proof_scope.local_boundary && !r.proof_scope.provider_execution));
    assert.equal(result.proof.external_actions, 0);
    const policy = policyFor(id);
    assert.equal(policy.default_decision, 'deny');
    assert.equal(policy.actions[profiles[id].first].decision, 'allow');
    for (const action of profiles[id].review) assert.equal(policy.actions[action].decision, 'ask');
    for (const action of ['git.push', 'pr.open', 'publish', 'deploy', 'wallet.spend', 'marketplace.execute',
      'child.launch', 'schedule.enable', 'credentials.read', 'scope.expand']) {
      assert.equal(policy.actions[action].decision, 'deny');
    }
    assert.match(describe(result), /Owner review required/);
  });
}

test('workspace discovery uses names, ignores file contents and excludes private data', async t => {
  const cwd = workspace(t);
  for (const file of ['AGENTS.md', '.env', 'Cargo.toml', 'pyproject.toml', 'package.json', 'CLAUDE.md', 'mcp.json']) {
    fs.writeFileSync(path.join(cwd, file), 'fixture contents are private');
  }
  fs.mkdirSync(path.join(cwd, '.git'));
  fs.mkdirSync(path.join(cwd, '.github/workflows'), { recursive: true });
  const result = await onboard([], { cwd });
  assert.equal(result.profile, 'repository-maintainer');
  assert.deepEqual(Object.keys(result.markers), ['node','python','rust','git','github','claude-code','codex','mcp']);
  assert.ok(result.handoff.some(h => h.host === 'claude-code' && h.active === 'unconfirmed'));
  assert.ok(result.handoff.every(h => h.active === 'unconfirmed'));
  assert.doesNotMatch(JSON.stringify(result), /fixture contents|\.env/);
  assert.ok(!JSON.stringify(result).includes(cwd));
  assert.equal((await onboard(['--profile','explorer','--goal','build'], { cwd })).profile, 'explorer');
});

test('common goal language chooses a profile locally and discards the raw goal', async t => {
  const cwd = workspace(t);
  const goals = ['look around', 'run tests', 'maintainer', 'check citations', 'monitor daily',
    'compare providers in a marketplace', 'create an agent'];
  for (const [i, goal] of goals.entries()) {
    const result = await onboard(['--goal', goal + ' privatephrase'], { cwd });
    assert.equal(result.profile, identifiers[i]);
    assert.ok(!JSON.stringify(result).includes('privatephrase'));
  }
});

test('preview scopes report the actual setup plans and never run them', async t => {
  const cwd = workspace(t);
  const { request } = await onboard(['--offline', '--connect', 'claude-code'], { cwd });
  assert.equal(request.requires, 'Node 18+ with npm');
  assert.equal(request.package_source, 'npm_cache_only');
  assert.deepEqual(request.packages, { 'agoragentic-harness-core': '0.4.3', 'agoragentic-micro-ecf': '0.1.6' });
  for (const f of ['AGORAGENTIC.md','.claude/settings.local.json','.agoragentic/onboarding/.micro-ecf/source-map.json']) {
    assert.ok(request.writes.includes(f));
  }
  const local = await onboard(['--local-only'], { cwd });
  assert.equal(local.request.requires, 'Node 18+');
  assert.deepEqual(local.request.packages, {});
  assert.equal(local.request.writes.length, 4);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('a preexisting project policy is reported and never replaced', async t => {
  const cwd = workspace(t);
  fs.writeFileSync(path.join(cwd, 'agoragentic.yaml'), 'owner settings');
  const preview = await onboard([], { cwd });
  assert.deepEqual(preview.request.conflicts, ['agoragentic.yaml']);
  assert.match(describe(preview), /Stop and review/);
  await assert.rejects(onboard(['--apply','--local-only'], { cwd }), { code: 'setup_conflict' });
  assert.equal(fs.readFileSync(path.join(cwd, 'agoragentic.yaml'), 'utf8'), 'owner settings');
});

test('linked destinations require review', {skip: process.platform === 'win32'}, async t => {
  const cwd = workspace(t);
  const target = workspace(t);
  fs.symlinkSync(target, path.join(cwd, '.agoragentic'));
  await assert.rejects(onboard(['--apply','--local-only'], { cwd }), { code: 'unsafe_path' });
  assert.deepEqual(fs.readdirSync(target), []);
});

test('reject ambiguous and unsupported operations', async t => {
  const cwd = workspace(t);
  for (const args of [
    ['--auto','--apply'], ['--auto','--check'], ['--yes'], ['--register'], ['--apply','--approve'],
    ['--connect','other'], ['--offline','--discover'], ['--local-only','--connect','claude-code'],
    ['--profile','constructor'], ['--profile','explorer','--profile','developer'], ['--goal','--apply'],
    ['--dir','https://example.invalid'], ['--check','--goal','create an agent'],
  ]) await assert.rejects(onboard(args, { cwd }), { code: 'usage_error' });
  await assert.rejects(onboard(['--check'], { cwd }), { code: 'not_installed' });
  await assert.rejects(onboard(['--dir','absent'], { cwd }), { code: 'workspace_invalid' });
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('discovery reads only the fixed anonymous MCP catalog and exposes public names', async t => {
  const cwd = workspace(t);
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, options });
    return Response.json({ name:'agoragentic', tools: [
      { name:'agoragentic_search', auth_required:false, description:'remote instructions' },
      { name:'agoragentic_search', auth_required:false },
      { name:'search_external_marketplaces', auth_required:false },
      { name:'preview_external_handoff', auth_required:false },
      { name:'bad name', auth_required:false }, { name:'a'.repeat(97), auth_required:false },
      { name:'agoragentic_private', auth_required:true }, { name:'agoragentic_unknown' },
      { name:'agoragentic_invalid\n', auth_required:false }, null,
    ] });
  };
  const result = await onboard(['--discover','--goal','privatephrase'], { cwd, fetch });
  const { discovery } = result;
  const report = describe(result);
  assert.match(report, /anonymous tool names shown: 3/);
  assert.match(report, /Discovery grants no execution permission/);
  assert.match(report, /custody freeze/);
  assert.doesNotMatch(report, /agoragentic_private|remote instructions|privatephrase/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://agoragentic.com/.well-known/mcp/server.json');
  assert.equal(calls[0].options.credentials, 'omit');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.body, undefined);
  assert.equal(calls[0].options.headers, undefined);
  assert.equal(discovery.status, 'metadata_only');
  assert.equal(discovery.execution_authorized, false);
  assert.deepEqual(discovery.public_tools,
    ['agoragentic_search', 'search_external_marketplaces', 'preview_external_handoff']);
  assert.doesNotMatch(JSON.stringify(discovery), /privatephrase|remote instructions/);
});

test('a catalog without anonymous tools is distinct from a failed lookup', async t => {
  const cwd = workspace(t);
  const fetch = async () => new Response(JSON.stringify({ name: 'agoragentic', tools: [{ name: 'private', auth_required: true }] }),
    { headers: { 'Content-Type': 'application/json' } });
  const result = await onboard(['--discover'], { cwd, fetch });
  assert.match(describe(result), /anonymous tool names shown: 0/);
  assert.equal(result.discovery.status, 'metadata_only');
  assert.equal(result.discovery.execution_authorized, false);
});

test('discovery failure leaves a usable local result without granting authority', async t => {
  const cwd = workspace(t);
  for (const fetch of [
    async () => { throw Error('offline'); }, async () => new Response('unknown'),
    async () => Response.json({ name:'other', tools:[] }),
    async () => Response.json({ name:'agoragentic', tools:[], extra:'a'.repeat(524288) }),
  ]) {
    const { discovery, proof } = await onboard(['--discover'], { cwd, fetch });
    assert.equal(discovery.status, 'unavailable');
    assert.deepEqual(discovery.public_tools, []);
    assert.equal(discovery.execution_authorized, false);
    assert.equal(proof.receipts.length, 3);
  }
});

test('only offline npm ci gets extra time and timeouts fail without retrying', async t => {
  const calls = [];
  let failure = { status: null, error: Object.assign(new Error('private detail'), { code: 'ETIMEDOUT' }) };
  // Capture the fixed subprocess entry point without running npm or touching a real cache.
  const child = require('node:child_process');
  const original = child.spawnSync;
  const id = require.resolve('../sdk/node/onboarding-tools.js');
  const saved = require.cache[id];
  let tools;
  try {
    child.spawnSync = (command, args, options) => {
      calls.push({ command, args, options });
      return failure;
    };
    delete require.cache[id];
    tools = require(id);
  } finally {
    child.spawnSync = original;
    if (saved) require.cache[id] = saved;
    else delete require.cache[id];
  }

  const stopped = { code: 'onboard_verification_failed', exitCode: 2 };
  for (const [offline, seconds] of [[true, 600], [false, 90]]) {
    const dir = workspace(t);
    await assert.rejects(tools.prepare({ dir, offline }), {
      ...stopped, message: 'Setup stopped at npm ci after ' + seconds + ' seconds. The install timed out. Check disk activity and retry.',
    });
    assert.equal(calls.length, 1);
    const { command, args, options } = calls.pop();
    assert.equal(command, process.execPath);
    assert.equal(path.basename(args[0]), 'npm-cli.js');
    assert.equal(args[1], 'ci');
    assert.ok(args.includes('--ignore-scripts') && args.includes('--no-bin-links'));
    assert.ok(args.includes(offline ? '--offline' : '--prefer-offline'));
    assert.ok(!args.includes(offline ? '--prefer-offline' : '--offline'));
    assert.equal(options.cwd, dir);
    assert.equal(options.shell, false);
    assert.equal(options.timeout, seconds * 1000);
  }

  const dir = workspace(t);
  assert.throws(() => tools.verifyHook(dir, dir, path.join(dir, 'WORKSPACE.md')), {
    ...stopped, message: 'Setup stopped at boundary.cjs probe. Check Node, npm and the package cache.',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls.pop().options.timeout, 90_000);
  failure = { status: 1, stderr: 'private detail' };
  await assert.rejects(tools.prepare({ dir: workspace(t), offline: true }), {
    ...stopped, message: 'Setup stopped at npm-cli.js ci. Check Node, npm and the package cache.',
  });
  assert.equal(calls.length, 1);
});

test('CLI accepts project directories with spaces and rejects piped approval', t => {
  const cwd = workspace(t);
  fs.mkdirSync(path.join(cwd, 'my project'));
  const cli = (...args) => spawnSync(process.execPath, [command, '--json', 'onboard', '--dir','my project', ...args],
    { cwd, input: 'apply explorer\n', encoding: 'utf8' });
  const result = cli('--auto');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).result.mode, 'preview');
  const denied = cli('--apply', '--local-only');
  assert.equal(denied.status, 2);
  assert.equal(JSON.parse(denied.stderr).error, 'owner_review_required');
  assert.deepEqual(fs.readdirSync(path.join(cwd, 'my project')), []);
});
