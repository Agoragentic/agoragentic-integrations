import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { verifyManifest } from '../scripts/verify-front-door-release-candidates.mjs';

const root = path.resolve(import.meta.dirname, '..');
const read = (relativePath) => readFileSync(path.join(root, relativePath), 'utf8');
const artifactNames = [
  'agoragentic-1.8.0-rc.0.tgz',
  'agoragentic-1.8.0rc0-py3-none-any.whl',
  'agoragentic-1.8.0rc0.tar.gz',
];

function writeFixture(directory, overrides = {}) {
  const artifacts = artifactNames.map((name) => {
    const content = Buffer.from(`fixture:${name}`);
    writeFileSync(path.join(directory, name), content);
    return {
      name,
      bytes: content.length,
      sha256: `sha256:${createHash('sha256').update(content).digest('hex')}`,
    };
  });
  const manifest = {
    schema: 'agoragentic.front-door-release-candidate-manifest.v2',
    publish_authorized: false,
    node_source_version: '1.7.2',
    python_source_version: '1.7.3',
    node_version: '1.8.0-rc.0',
    python_version: '1.8.0rc0',
    artifacts,
    ...overrides,
  };
  writeFileSync(path.join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

test('front-door candidate build is versioned, non-publishing, and offline-verifiable', () => {
  const build = read('scripts/build-front-door-release-candidates.mjs');
  const verify = read('scripts/verify-front-door-release-candidates.mjs');
  const workflow = read('.github/workflows/front-door-release-candidate.yml');

  assert.match(build, /NODE_RC_VERSION = '1\.8\.0-rc\.0'/);
  assert.match(build, /PYTHON_RC_VERSION = '1\.8\.0rc0'/);
  assert.match(build, /publish_authorized: false/);
  assert.match(verify, /'--offline'/);
  assert.match(verify, /'--no-index'/);
  assert.match(workflow, /^permissions:\s*\n\s*contents: read$/m);
  assert.doesNotMatch(
    `${build}\n${verify}\n${workflow}`,
    /npm\s+publish|twine\s+upload|gh-action-pypi-publish|id-token:\s*write/i,
  );
});

test('candidate verifier rejects false source attribution and unmanifested files', () => {
  const sourceFixture = mkdtempSync(path.join(tmpdir(), 'agoragentic-front-door-source-mutation-'));
  const extraFixture = mkdtempSync(path.join(tmpdir(), 'agoragentic-front-door-extra-artifact-'));
  try {
    writeFixture(sourceFixture);
    assert.equal(verifyManifest(sourceFixture).python_source_version, '1.7.3');
    for (const wrong of [
      { node_source_version: '1.7.3' },
      { python_source_version: '1.7.2' },
      { source_version: 'tampered-source' },
      { publish_authorized: true },
    ]) {
      writeFixture(sourceFixture, wrong);
      assert.throws(() => verifyManifest(sourceFixture), /manifest contract is invalid/);
    }

    writeFixture(extraFixture);
    writeFileSync(path.join(extraFixture, 'unmanifested-package.tgz'), 'unreviewed', 'utf8');
    assert.throws(() => verifyManifest(extraFixture), /directory contains an unexpected entry/);
  } finally {
    rmSync(sourceFixture, { recursive: true, force: true });
    rmSync(extraFixture, { recursive: true, force: true });
  }
});

test('development CLI emits one JSON record without changing toolkit selection or approval boundaries', async () => {
  const { runCli, parseArgs } = await import('../sdk/node/agent-os.js');
  async function invoke(args, expected) {
    let stdout = '', stderr = '';
    const code = await runCli(args, {}, {
      stdout: { write(chunk) { stdout += chunk; } },
      stderr: { write(chunk) { stderr += chunk; } },
    }, { spawn() { assert.fail('the fixture must never launch a child'); } });
    assert.equal(code, expected);
    assert.equal(code ? stdout : stderr, '');
    const text = code ? stderr : stdout;
    if (args.includes('--json')) assert.match(text, /^[^\r\n]+\n$/);
    return JSON.parse(text);
  }
  const full = await invoke(['toolkit', 'json'], 0);
  assert.deepEqual(await invoke(['toolkit', '--json'], 0), full);
  assert.deepEqual(await invoke(['toolkit', 'commands'], 0).then(r => r.result.commands), full.result.commands);
  assert.match((await invoke(['--json', 'help'], 0)).result, /--json/);
  assert.equal((await invoke(['--json', 'unknown'], 2)).error, 'usage_error');
  assert.equal((await invoke(['mcp', '--json'], 0)).result.operational, false);
  assert.match((await invoke(['mcp', '--run', '--json'], 2)).message, /MCP_RISK_FORK_ENFORCEMENT_REQUIRED/);
  assert.equal((await invoke(['explain-run', '--json', '--unexpected'], 2)).ok, false);
  const child = parseArgs(['run', '--', 'node', '--json']);
  assert.deepEqual(child.positionals, ['run', 'node', '--json']);
  assert.equal(child.flags.json, undefined);
  assert.equal(child.flags.yes, undefined);
});

test('run --json isolates child output while retaining exit status and policy receipts', t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'agoragentic-json-run-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = path.join(root, 'sdk/node/agent-os.js');
  const invoke = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd, encoding: 'utf8', windowsHide: true,
      env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
    });
    assert.ifError(result.error);
    return result;
  };
  assert.equal(invoke('init', '--yes').status, 0);
  const child = ['--', process.execPath, '-e', "console.log('child-out'); console.error('child-err'); process.exitCode = +process.argv[1]"];
  const denied = invoke('run', '--json', ...child, '0');
  assert.equal(denied.status, 3);
  assert.equal(denied.stdout, '');
  assert.equal(JSON.parse(denied.stderr).response.receipt.outcome, 'not_executed');

  for (const code of [0, 7]) {
    const result = invoke('run', '--json', '--yes', ...child, String(code));
    assert.equal(result.status, code);
    assert.equal(code ? result.stdout : result.stderr, '');
    const text = code ? result.stderr : result.stdout;
    assert.match(text, /^[^\r\n]+\n$/);
    assert.doesNotMatch(text, /child-out|child-err/);
    const record = JSON.parse(text);
    assert.equal(record.ok, code === 0);
    const outcome = code ? record.response : record.result;
    assert.equal(outcome.exit_code, code);
    assert.equal(outcome.receipt.outcome, code ? 'failed' : 'completed');
    assert.equal(outcome.receipt.decision.approval_granted, true);
  }

  const plain = invoke('run', '--yes', ...child, '0');
  assert.equal(plain.status, 0);
  assert.match(plain.stdout, /^child-out\r?\n/);
  assert.match(plain.stderr, /^child-err\r?\n/);
});
