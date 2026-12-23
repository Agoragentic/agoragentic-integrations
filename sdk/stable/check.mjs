// Build and exercise the stable pair without installing from the registry.
// Only a matching release tag can select one of the two tested tarballs for publication.
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { assembleStable } from './assemble.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const repo = 'Agoragentic/agoragentic-integrations';
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const sdk = read(join(root, 'node/package.json'));
const cli = read(join(root, 'agent-os-cli/package.json'));
const { version } = sdk;
assert.match(version, /^1\.8\.\d+$/);
assert.equal(cli.version, version);
assert.deepEqual(cli.dependencies, { agoragentic: '^' + version });
assert.equal(read(join(root, '../../mcp/package.json')).private, true);

const packages = [
  { pkg: sdk, name: 'agoragentic', dir: 'node', prefix: 'sdk-v', bin: 'agent-os.js' },
  { pkg: cli, name: 'agoragentic-os', dir: 'agent-os-cli', prefix: 'agent-os-cli-v', bin: 'cli.js' },
];
for (const { pkg, name, dir, bin } of packages) {
  assert.equal(pkg.name, name);
  assert.equal(pkg.repository.url, 'git+https://github.com/' + repo + '.git');
  assert.equal(pkg.repository.directory, 'sdk/stable/' + dir);
  assert.deepEqual(pkg.bin, { ...(dir === 'node' ? { agoragentic: bin } : {}), 'agoragentic-os': bin, agora: bin });
  assert.equal(pkg.scripts, undefined);
  assert.deepEqual(pkg.publishConfig, { access: 'public' });
}
// Compare every other field with the public 1.7.2 toolkit. The development
// preview has different payment availability and command restrictions.
const toolkit = read(join(root, 'node/agent-toolkit.generated.json'));
assert.equal(toolkit.package.mcp_transport.operational, false);
assert.equal(toolkit.package.mcp_command, null);
assert.equal(toolkit.package.mcp_protocol_command, null);
for (const key of ['mcp_command', 'mcp_protocol_command', 'mcp_transport']) delete toolkit.package[key];
assert.equal(createHash('sha256').update(JSON.stringify(toolkit)).digest('hex'),
  'a7d6e428b09b38dd629f5e18ce7d3d731234d83ddcd8830873b64df8b884ba26', 'unexpected change to stable toolkit metadata');
const prefix = process.argv[2];
const selected = packages.find((p) => p.prefix === prefix);
if (prefix !== undefined) {
  assert.ok(selected, 'unexpected package selector');
  assert.equal(process.env.GITHUB_REPOSITORY, repo);
  assert.equal(process.env.GITHUB_EVENT_NAME, 'release');
  assert.equal(process.env.RELEASE_TAG, prefix + version);
  assert.equal(process.env.GITHUB_REF, 'refs/tags/' + prefix + version);
}

const work = mkdtempSync(join(tmpdir(), 'stable-npm-'));
const env = { ...process.env, npm_config_offline: 'true', npm_config_ignore_scripts: 'true' };
for (const item of packages) {
  const { dir, name } = item;
  const { source, expected } = assembleStable(work, dir);
  const [pack] = JSON.parse(execSync('npm pack --ignore-scripts --json --pack-destination ..',
    { cwd: source, env, encoding: 'utf8' }));
  assert.deepEqual(pack.files.map((f) => f.path).sort(), expected);
  assert.equal(pack.filename, name + '-' + version + '.tgz');
  item.file = join(work, pack.filename);
  item.sha512 = createHash('sha512').update(readFileSync(item.file)).digest('hex');
  assert.equal(pack.integrity, 'sha512-' + Buffer.from(item.sha512, 'hex').toString('base64'));
  console.log(pack.filename, pack.integrity);
}
// An empty install directory can inherit a parent npm project, even at a
// drive root on Windows. Establish and verify the disposable consumer first.
const consumer = { name: 'agoragentic-stable-check', private: true };
writeFileSync(join(work, 'package.json'), JSON.stringify(consumer), { flag: 'wx' });
const prefixDir = execSync('npm prefix', { cwd: work, env, encoding: 'utf8' }).trim();
assert.equal(prefixDir, work, 'npm must install only inside the disposable consumer');
execSync('npm install --offline --ignore-scripts --no-audit --no-fund --no-package-lock ' +
  './agoragentic-' + version + '.tgz ./agoragentic-os-' + version + '.tgz', { cwd: work, env });

function probe(args, success = true, compact = false) {
  const result = spawnSync(process.execPath, args, {
    cwd: work, encoding: 'utf8', timeout: 20000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, AGORAGENTIC_NO_SPEND: '1',
      TMPDIR: work, TMP: work, TEMP: work },
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  assert.equal(result.status === 0, success, result.stderr + result.stdout);
  if (compact) {
    assert.equal(result.status, success ? 0 : 2);
    assert.equal(success ? result.stderr : result.stdout, '');
    const line = success ? result.stdout : result.stderr;
    assert.match(line, /^[^\r\n]+\n$/);
    assert.equal(line, JSON.stringify(JSON.parse(line)) + '\n');
  }
  return result.stdout + result.stderr;
}
probe(['--input-type=module', '-e', `
  import assert from 'node:assert/strict';
  import { createRequire } from 'node:module';
  import sdk, { agoragentic, AgoragenticClient } from 'agoragentic';
  import { govern, createDefaultPolicy } from 'agoragentic/governance';
  assert.equal(createRequire(import.meta.url)('agoragentic/governance').govern, govern);
  const policy = createDefaultPolicy();
  policy.actions['fixture.publish'] = { decision: 'deny' };
  let published = false;
  const blocked = govern(() => { published = true; }, {
    action: 'fixture.publish', approved: true, policy,
  });
  await assert.rejects(blocked(), { code: 'policy_denied' });
  assert.equal(published, false);
  assert.equal(agoragentic, sdk);
  assert.equal(createRequire(import.meta.url)('agoragentic').AgoragenticClient, AgoragenticClient);
  const client = new AgoragenticClient({ baseUrl: 'https://unit.invalid' });
  const { runCli, parseArgs } = createRequire(import.meta.url)('agoragentic/agent-os');
  assert.deepEqual(parseArgs(['toolkit', '--', '--json']), { flags: {}, positionals: ['toolkit', '--json'] });
  const { writeFileSync } = await import('node:fs');
  const longBase = new AgoragenticClient({ baseUrl: 'https://unit.invalid' + '/'.repeat(65536) });
  assert.equal(longBase.baseUrl, 'https://unit.invalid');
  const attribution = [];
  globalThis.fetch = async (_, options) => {
    assert.equal(options.headers['User-Agent'], 'agoragentic-node/${version}');
    attribution.push(options.headers['X-Agoragentic-Attribution']);
    return Response.json({});
  };
  for (const attributionSource of ['direct', 'github', 'assistant', 'directory']) {
    const opts = { apiKey: 'offline-fixture', attributionSource };
    await new AgoragenticClient(opts).receipt('rcpt_test');
    const reporting = new AgoragenticClient({ ...opts, clientAttribution: true });
    await reporting.match('fixture', { max_cost: 0 });
    await reporting.invoke('cap_test', {}, { maxCost: 0 });
    await reporting.receipt('rcpt_test');
    reporting.attributionSource = 'unexpected;value';
    await reporting.receipt('rcpt_test');
    const header = 'v1;node_sdk;${version};' + attributionSource;
    assert.deepEqual(attribution.splice(0), [undefined, undefined, header, header, undefined]);
  }
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(new URL(url).searchParams.getAll('max_cost'));
    return Response.json({ providers: [], matches: 0 });
  };
  const cliIO = { stdout: { write() {} }, stderr: { write() {} } };
  const cliEnv = { AGORAGENTIC_API_KEY: 'offline-fixture', AGORAGENTIC_BASE_URL: 'https://unit.invalid' };
  for (const args of [['execute', '--task', 'echo'], ['invoke', 'cap_test']]) {
    assert.equal(await runCli([...args, '--max-cost', '0', '--json'], cliEnv, cliIO), 2);
  }
  assert.deepEqual(seen, []);
  await client.match('echo', { max_cost: 0 });
  assert.equal(await runCli(['match', '--task', 'echo', '--max-cost', '0'], cliEnv, cliIO), 0);
  assert.deepEqual(seen, [['0'], ['0']]);
  const invocations = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://unit.invalid/api/invoke/cap_test');
    assert.equal(options.method, 'POST');
    invocations.push(JSON.parse(options.body));
    return Response.json({ status: 'success' });
  };
  for (const maxCost of [0, 0.01]) {
    await client.invoke('cap_test', {}, { maxCost });
    assert.equal(await runCli(['invoke', 'cap_test', '--yes', '--max-cost', String(maxCost)], cliEnv, cliIO), 0);
    const expected = { input: {}, max_cost: maxCost };
    assert.deepEqual(invocations.splice(0), [expected, expected]);
  }
  await client.invoke('cap_test');
  assert.deepEqual(invocations, [{ input: {} }]);
  const agents = [];
  const bodies = [];
  const redirects = [];
  globalThis.fetch = async (_, options) => {
    agents.push(options.headers['User-Agent']);
    redirects.push(options.redirect);
    bodies.push(options.body);
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const sink = { write() {} };
  const io = { stdout: sink, stderr: sink };
  await runCli(['doctor'], {}, io);
  await runCli(['x402', 'info'], {}, io);
  assert.deepEqual(agents, ['agoragentic-os-cli/${version}', 'agora-cli/${version}']);
  const review = ['arbiter', 'review', '--payload', '{}'];
  await runCli(review, { AGORAGENTIC_ADMIN_SECRET: 'offline-fixture' }, io);
  assert.equal(redirects.length, 3);
  assert.equal(redirects[2], 'error');
  writeFileSync('input.json', '{"name":"sample"}');
  const { mkdirSync, renameSync } = await import('node:fs');
  mkdirSync('directory.json');
  writeFileSync('broken.json', '{invalid');
  if (process.platform !== 'win32') {
    const { symlinkSync } = await import('node:fs');
    symlinkSync('input.json', 'linked.json');
    assert.notEqual(await runCli(['preview', '--file', 'linked.json'], { AGORAGENTIC_API_KEY: 'offline-fixture' }, io), 0);
  }
  writeFileSync('input.txt', '{"name":"unintended"}');
  writeFileSync('true', '{"name":"shadow"}');
  const env = { AGORAGENTIC_API_KEY: 'offline-fixture' };
  for (const cmd of [['preview'], ['deploy', 'preview']]) {
    assert.notEqual(await runCli([...cmd, '--input-json', 'input.json'], env, io), 0);
    assert.notEqual(await runCli([...cmd, '--file', 'input.txt'], env, io), 0);
  }
  for (const name of ['directory.json', 'broken.json', 'missing.json']) {
    assert.notEqual(await runCli(['preview', '--file', name], env, io), 0);
  }
  renameSync('broken.json', 'rejected.json');
  assert.equal(bodies.length, 3);
  assert.equal(await runCli(['preview', '--file', 'input.json'], env, io), 0);
  assert.equal(JSON.parse(bodies.at(-1)).name, 'sample');
  assert.equal(await runCli(['deploy', 'preview', '--input-json', '{"name":"inline"}'], env, io), 0);
  assert.equal(JSON.parse(bodies.at(-1)).name, 'inline');
  assert.equal(await runCli(['arbiter', 'review', '--payload', 'true'],
    { AGORAGENTIC_ADMIN_SECRET: 'offline-fixture' }, io), 0);
  assert.equal(JSON.parse(bodies.at(-1)).name, undefined);
  assert.equal(await runCli(['arbiter', 'review', '--payload', 'input.json'],
    { AGORAGENTIC_ADMIN_SECRET: 'offline-fixture' }, io), 0);
  assert.equal(JSON.parse(bodies.at(-1)).name, 'sample');
  await client.deployPreview({ name: 'public' });
  assert.deepEqual(redirects.slice(3), Array(5).fill('error'));
  const keys = [];
  client._post = async (_, body) => {
    keys.push(body.idempotency_key);
    if (keys.length === 1) throw new Error('no response');
    return {};
  };
  const call = () => client.reconcileDeploymentIntent('fixture', { note: 'offline' });
  await assert.rejects(call, /no response/);
  await call();
  await call();
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[1], keys[2]);
`]);
for (const { name, bin } of packages) {
  const path = join(work, 'node_modules', name);
  const installed = read(join(path, 'package.json'));
  assert.equal(installed.version, version);
  assert.equal(installed.engines.node, '>=18.0.0', name);
  assert.match(readFileSync(join(path, 'README.md'), 'utf8'), /Node\.js 18\.0\.0 or newer/, name);
  const command = join(path, bin);
  const json = (args, success = true) => JSON.parse(probe([command, ...args], success, true));
  const preview = json(['onboard', '--auto', '--profile', 'explorer', '--json']).result;
  assert.equal(preview.mode, 'preview');
  assert.equal(preview.request.requires, 'Node 18+ with npm');
  assert.match(probe([command, 'onboard', '--help']), /Node 18\+ with npm/);
  assert.equal(preview.profiles.length, 7);
  assert.deepEqual(preview.proof.receipts.map(r => r.decision.decision), ['allow', 'ask', 'deny']);
  assert.equal(preview.discovery.status, 'offline');
  assert.equal(json(['onboard', '--apply', '--local-only', '--json'], false).error, 'owner_review_required');
  const result = json(['demo', '--json']).result;
  assert.equal(result.mode, 'local_demo');
  assert.equal(result.published, false);
  assert.deepEqual(result.receipts.map(r => r.outcome), ['completed', 'not_executed']);
  assert.equal(result.receipts[1].decision.reason, 'explicit_approval_required');
  assert.equal(json(['init', '--json']).result.status, 'planned');
  assert.equal(json(['--json', 'help']).result, probe([command, 'help']));
  assert.match(json(['help', '--json']).result, /--json/);
  assert.deepEqual(json(['toolkit', '--json']), JSON.parse(probe([command, 'toolkit', 'json'])));
  assert.equal(json(['--json', 'unknown'], false).error, 'usage_error');
  assert.match(json(['mcp', '--run', '--json'], false).message, /MCP_RISK_FORK_ENFORCEMENT_REQUIRED/);
  const status = JSON.parse(probe([command, 'mcp'])).result;
  assert.deepEqual(json(['mcp', '--json']).result, status);
  assert.equal(status.operational, false);
  assert.equal(status.install, null);
  assert.equal(status.config, null);
  assert.match(probe([command, 'mcp', '--run'], false), /MCP_RISK_FORK_ENFORCEMENT_REQUIRED/);
}
const canonical = join(work, 'node_modules', 'agoragentic', 'agent-os.js');
assert.equal(JSON.parse(probe([canonical, 'init', '--yes', '--json'])).result.written, true);
const child = ['--', process.execPath, '-e', "console.log('private-fixture-value')"];
const blocked = JSON.parse(probe([canonical, 'run', '--json', ...child], false));
assert.equal(blocked.response.receipt.outcome, 'not_executed');
const output = probe([canonical, 'run', '--yes', '--json', ...child]);
assert.doesNotMatch(output, /private-fixture-value/);
assert.equal(JSON.parse(output).result.receipt.outcome, 'completed');
console.log('Installed pair passed governance, CJS, ESM, retry identity and MCP-disabled checks on', process.version);
if (selected) {
  // The publish job downloads only this archive and verifies its digest.
  const sdkIntegrity = 'sha512-' + Buffer.from(packages[0].sha512, 'hex').toString('base64');
  appendFileSync(process.env.GITHUB_OUTPUT,
    'archive=' + selected.file + '\nsha512=' + selected.sha512 +
    '\nversion=' + version + '\nsdk_integrity=' + sdkIntegrity + '\n');
} else {
  console.log('Verified archives in', work);
}
