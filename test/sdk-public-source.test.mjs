import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const sdkRoot = path.join(root, 'sdk');

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function readJson(relativePath) {
  return JSON.parse(read(relativePath));
}

test('public SDK source versions and repository paths are synchronized', () => {
  const nodePackage = readJson('sdk/node/package.json');
  const cliPackage = readJson('sdk/agent-os-cli/package.json');
  const pythonProject = read('sdk/python/pyproject.toml');
  const pythonInit = read('sdk/python/src/agoragentic/__init__.py');
  const pythonClient = read('sdk/python/src/agoragentic/client.py');

  assert.equal(nodePackage.version, '1.7.2');
  assert.equal(cliPackage.version, '1.7.1');
  assert.equal(cliPackage.dependencies.agoragentic, '^1.7.1');
  assert.equal(nodePackage.repository.directory, 'sdk/node');
  assert.equal(cliPackage.repository.directory, 'sdk/agent-os-cli');
  assert.match(pythonProject, /^version = "1\.8\.0"$/m);
  assert.match(pythonInit, /^__version__ = "1\.8\.0"$/m);
  assert.match(pythonClient, /^_SDK_VERSION = "1\.8\.0"$/m);
});

test('Node ESM source imports and exposes the documented entry contract', async () => {
  const entry = path.join(sdkRoot, 'node', 'index.mjs');
  const mod = await import(pathToFileURL(entry).href);
  assert.ok(mod.default);
  assert.equal(mod.agoragentic, mod.default);
  assert.equal(typeof mod.AgoragenticClient, 'function');
});

test('public package mirror excludes the obsolete root Python package and retired Syrin exports', () => {
  assert.equal(fs.existsSync(path.join(root, 'pyproject.toml')), false);
  assert.equal(fs.existsSync(path.join(root, 'src', 'agoragentic')), false);
  assert.match(read('.gitignore'), /^sdk\/python\/src\/\*\.egg-info\/$/m);

  const publicPackageFiles = [
    'sdk/node/package.json',
    'sdk/node/index.js',
    'sdk/node/index.d.ts',
    'sdk/python/pyproject.toml',
    'sdk/python/src/agoragentic/__init__.py',
  ];
  for (const relativePath of publicPackageFiles) {
    assert.doesNotMatch(read(relativePath), /syrin/i, `${relativePath} must not expose retired Syrin package APIs`);
  }
});

test('PyPI trusted publishing builds from the public sdk/python source', () => {
  const assertHandoff = (workflow) => {
    const text = workflow.replaceAll('\r\n', '\n');
    const buildStart = text.indexOf('\n  build:');
    const publishStart = text.indexOf('\n  publish:');
    assert.ok(buildStart >= 0 && publishStart > buildStart, 'build and publish must be separate jobs');
    const buildJob = text.slice(buildStart, publishStart);
    const publishJob = text.slice(publishStart);

    assert.match(buildJob, /working-directory: sdk\/python/);
    const permissions = (job) => job.match(/^    permissions:\n((?:      [^\n]*\n)+)/m)?.[1].trim().split('\n').map((line) => line.trim()).sort();
    assert.deepEqual(permissions(buildJob), ['contents: read'], 'build permissions must remain read-only');
    assert.doesNotMatch(buildJob, /id-token:\s*write/);
    assert.match(buildJob, /python -m pip install --require-hashes --only-binary=:all: -r requirements-build\.txt/);
    assert.match(buildJob, /python -m build --no-isolation/);
    assert.match(buildJob, /env:\n\s+RELEASE_TAG: \$\{\{ github\.event\.release\.tag_name \}\}/);
    assert.match(buildJob, /test "\$\{RELEASE_TAG\}" = "py-v\$\{package_version\}"/);
    assert.match(buildJob, /path: sdk\/python\/dist\//);
    assert.match(buildJob, /actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9/);

    const uploadName = buildJob.match(/name: (agoragentic-python-\$\{\{ github\.event\.release\.tag_name \}\})/);
    const downloadName = publishJob.match(/name: (agoragentic-python-\$\{\{ github\.event\.release\.tag_name \}\})/);
    assert.ok(uploadName && downloadName, 'build and publish must name the artifact');
    assert.equal(uploadName[1], downloadName[1], 'publish must download the exact build artifact');
    assert.match(publishJob, /needs: build/);
    assert.deepEqual(permissions(publishJob), ['contents: read', 'id-token: write']);
    assert.match(publishJob, /actions\/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333/);
    assert.match(publishJob, /path: dist\//);
    assert.match(publishJob, /pypa\/gh-action-pypi-publish@7245906fb61fa33a13554f9d5fb856fe61758086/);
    assert.match(publishJob, /packages-dir: dist\//);
    assert.equal((publishJob.match(/uses:/g) ?? []).length, 2, 'publisher may only download and invoke PyPI publisher');
    assert.doesNotMatch(publishJob, /actions\/checkout@|\brun:\s*|python -m build/);
    assert.doesNotMatch(text, /password:|api-token:|PYPI_API_TOKEN/);
  };

  const workflow = read('.github/workflows/publish-pypi.yml').replaceAll('\r\n', '\n');
  assertHandoff(workflow);
  assert.throws(() => assertHandoff(workflow.replace('name: agoragentic-python-${{ github.event.release.tag_name }}', 'name: wrong-artifact')), /artifact/);
  assert.throws(() => assertHandoff(workflow.replace('contents: read', 'contents: read\n      id-token: write')), /build permissions/);
  assert.throws(() => assertHandoff(workflow.replace('--require-hashes', '--no-deps')), /--require-hashes/);
  assert.throws(() => assertHandoff(workflow.replace('      - name: Publish to PyPI with Trusted Publishing', '      - uses: actions\/checkout@deadbeef\n\n      - name: Publish to PyPI with Trusted Publishing')), /publisher may only/);
  assert.throws(() => assertHandoff(workflow.replace('      - name: Publish to PyPI with Trusted Publishing', '      - name: Unexpected publisher run\n        run: echo bad\n\n      - name: Publish to PyPI with Trusted Publishing')), /run:/);
});

test('active trusted publishers bind release tags through environment variables', () => {
  const workflow = read('.github/workflows/publish-pypi.yml');
  assert.match(workflow, /RELEASE_TAG: \$\{\{ github\.event\.release\.tag_name \}\}/);
  assert.match(workflow, /test "\$\{RELEASE_TAG\}"/);
  assert.doesNotMatch(workflow, /test "\$\{\{ github\.event\.release\.tag_name \}\}"/);
});

test('disabled MCP publication workflow remains a manual read-only guard', () => {
  const workflow = read('.github/workflows/publish-mcp.yml');
  assert.match(workflow, /^\s*workflow_dispatch:\s*$/m);
  assert.match(workflow, /^\s*contents:\s*read\s*$/m);
  assert.doesNotMatch(workflow, /^\s*(?:release|push|pull_request|schedule|workflow_run):\s*$/m);
  assert.doesNotMatch(workflow, /npm\s+publish/i);
  assert.doesNotMatch(workflow, /id-token:\s*write/i);
});

test('direct SDK and CLI calls preserve explicit cost limits and omit absent ones', async (t) => {
  const { AgoragenticClient } = await import('../sdk/node/index.mjs');
  const { runCli } = await import('../sdk/node/agent-os.js');
  const baseUrl = 'https://unit.invalid';
  const apiKey = 'offline-fixture';
  const client = new AgoragenticClient({ baseUrl, apiKey });
  const env = { AGORAGENTIC_API_KEY: apiKey, AGORAGENTIC_BASE_URL: baseUrl };
  const io = { stdout: { write() {} }, stderr: { write() {} } };
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, baseUrl + '/api/invoke/cap_test');
    assert.equal(options.method, 'POST');
    bodies.push(JSON.parse(options.body));
    return Response.json({ status: 'success' });
  });

  for (const maxCost of [0, 0.01]) {
    await client.invoke('cap_test', {}, { maxCost });
    assert.equal(await runCli(['invoke', 'cap_test', '--yes', '--max-cost', String(maxCost)], env, io), 0);
    const expected = { input: {}, max_cost: maxCost };
    assert.deepEqual(bodies.splice(0), [expected, expected]);
  }
  await client.invoke('cap_test');
  await client.invoke('cap_test', {}, { maxCost: null });
  assert.equal(await runCli(['invoke', 'cap_test', '--yes', '--quote', 'q_test'], env, io), 0);
  assert.deepEqual(bodies.splice(0), [{ input: {} }, { input: {} }, { input: {}, quote_id: 'q_test' }]);

  assert.notEqual(await runCli(['invoke', 'cap_test', '--yes'], env, io), 0);
  assert.notEqual(await runCli(['invoke', 'cap_test', '--max-cost', '0'], env, io), 0);
  assert.deepEqual(bodies, []);
});

test('Node client attribution is explicit, endpoint-scoped, and redirect-safe', async () => {
  const entry = path.join(sdkRoot, 'node', 'index.mjs');
  const { AgoragenticClient } = await import(pathToFileURL(entry).href);
  const previousFetch = globalThis.fetch;
  const previousCi = process.env.CI;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    delete process.env.CI;
    const client = new AgoragenticClient({
      apiKey: 'amk_test',
      clientAttribution: true,
    });
    await client.execute('echo', { value: true });
    await client.invoke('cap_test', { value: true });
    await client.receipt('rcpt_test');
    await client.match('echo');
    await client.clearClientAttribution();
    assert.equal(calls[0].options.headers['X-Agoragentic-Attribution'], 'v1;node_sdk;1.7.2;direct');
    assert.equal(calls[1].options.headers['X-Agoragentic-Attribution'], 'v1;node_sdk;1.7.2;direct');
    assert.equal(calls[2].options.headers['X-Agoragentic-Attribution'], 'v1;node_sdk;1.7.2;direct');
    assert.equal(calls[0].options.redirect, 'error');
    assert.equal(calls[3].options.headers['X-Agoragentic-Attribution'], undefined);
    assert.equal(calls[4].options.method, 'DELETE');
    assert.equal(calls[4].options.headers['X-Agoragentic-Attribution'], undefined);

    const local = new AgoragenticClient({ apiKey: 'amk_test', clientAttribution: true, baseUrl: 'http://localhost:1' });
    await local.execute('echo', {});
    assert.equal(calls[5].options.headers['X-Agoragentic-Attribution'], undefined);

    for (const flag of [undefined, false, 'false', 'true', 1]) {
      const silent = new AgoragenticClient({ apiKey: 'amk_test', clientAttribution: flag });
      assert.equal(silent._shouldSendClientAttribution('POST', '/api/execute'), false);
    }
    assert.equal(client._shouldSendClientAttribution('GET', '/api/commerce/receipts/abc'), false);
    const viaGithub = new AgoragenticClient({ apiKey: 'amk_test', clientAttribution: true, attributionSource: 'github' });
    await viaGithub.receipt('rcpt_test');
    assert.equal(calls.at(-1).options.headers['X-Agoragentic-Attribution'], 'v1;node_sdk;1.7.2;github');

    process.env.CI = 'true';
    const ci = new AgoragenticClient({ apiKey: 'amk_test', clientAttribution: true });
    await ci.execute('echo', {});
    assert.equal(calls.at(-1).options.headers['X-Agoragentic-Attribution'], undefined);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
  }
});
