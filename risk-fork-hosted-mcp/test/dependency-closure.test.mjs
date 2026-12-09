import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const hostedRoot = fileURLToPath(new URL('..', import.meta.url));
const coreRoot = path.resolve(hostedRoot, '..', 'risk-fork');
const json = async (root, file) => JSON.parse(await readFile(path.join(root, file), 'utf8'));
const corePackage = await json(coreRoot, 'package.json');
const coreLock = await json(coreRoot, 'package-lock.json');
const hostedPackage = await json(hostedRoot, 'package.json');
const hostedLock = await json(hostedRoot, 'package-lock.json');

// Compare resolved package identities and edges, not just the top-level version.
// Optional runtime edges are included; the separately qualified E2B peer is not.
function runtimeClosure(lock, dependencies) {
  assert.equal(lock.lockfileVersion, 3);
  const pending = Object.keys(dependencies).map((name) => ({ name, parent: '' }));
  const records = new Map();
  while (pending.length) {
    const { name, parent } = pending.shift();
    let directory = parent;
    let key;
    for (;;) {
      const candidate = directory ? `${directory}/node_modules/${name}` : `node_modules/${name}`;
      if (lock.packages[candidate]) { key = candidate; break; }
      assert.notEqual(directory, '', `missing locked runtime dependency: ${name}`);
      directory = path.posix.dirname(directory);
      if (directory === '.') directory = '';
    }
    if (records.has(key)) continue;
    const record = lock.packages[key];
    assert.equal(record.link, undefined, `linked runtime dependency: ${key}`);
    assert.match(record.integrity, /^sha512-[A-Za-z0-9+/]+=*$/, key);
    assert.match(record.version, /^\d+\.\d+\.\d+$/, key);
    assert.match(record.resolved, /^https:\/\/registry\.npmjs\.org\//, key);
    records.set(key, {
      version: record.version,
      integrity: record.integrity,
      resolved: record.resolved,
      dependencies: record.dependencies ?? {},
      optionalDependencies: record.optionalDependencies ?? {},
      peerDependencies: record.peerDependencies ?? {},
      peerDependenciesMeta: record.peerDependenciesMeta ?? {},
    });
    for (const child of Object.keys({ ...record.dependencies, ...record.optionalDependencies })) {
      pending.push({ name: child, parent: key });
    }
  }
  return Object.fromEntries([...records].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function assertAligned(candidate) {
  assert.deepEqual(corePackage.dependencies, { ajv: '8.20.0', 'ajv-formats': '3.0.1', pg: '8.23.1' });
  assert.deepEqual(coreLock.packages[''].dependencies, corePackage.dependencies);
  for (const [name, version] of Object.entries(corePackage.dependencies)) {
    assert.equal(hostedPackage.devDependencies[name], version, name);
    assert.equal(candidate.packages[''].devDependencies[name], version, name);
  }
  const core = runtimeClosure(coreLock, corePackage.dependencies);
  const hosted = runtimeClosure(candidate, corePackage.dependencies);
  assert.deepEqual(hosted, core, 'complete core runtime dependency closure must match');
  assert.equal(hosted['node_modules/pg'].version, '8.23.1');
  assert.equal(hosted['node_modules/pg-native'], undefined);
  return hosted;
}

test('hosted graph matches the complete reviewed core runtime lock closure and bundled bytes', async () => {
  const closure = assertAligned(hostedLock);
  const manifest = await json(hostedRoot, 'integrity-manifest.json');
  const unbundled = [];
  for (const [key, record] of Object.entries(closure)) {
    const bytes = await readFile(path.join(hostedRoot, key, 'package.json'));
    const installed = JSON.parse(bytes);
    assert.equal(installed.version, record.version, key);
    const inputPath = `risk-fork-hosted-mcp/${key}/package.json`;
    const input = manifest.inputs.find((entry) => entry.path === inputPath);
    if (!input) {
      unbundled.push(key);
      continue;
    }
    assert.equal(input.bytes, bytes.length, key);
    assert.equal(input.sha256, `sha256:${createHash('sha256').update(bytes).digest('hex')}`, key);
    const notice = manifest.third_party_notices.sources.find((entry) => entry.package === installed.name);
    assert.equal(notice?.version, record.version, key);
    for (const selected of manifest.inputs.filter((entry) => entry.path.startsWith(`risk-fork-hosted-mcp/${key}/`))) {
      const selectedBytes = await readFile(path.resolve(hostedRoot, '..', selected.path));
      assert.equal(selected.bytes, selectedBytes.length, selected.path);
      assert.equal(selected.sha256, `sha256:${createHash('sha256').update(selectedBytes).digest('hex')}`, selected.path);
    }
  }
  // require-from-string remains in the compared lock closure but is used only
  // by AJV's unused AjvPack. The optional pg-cloudflare path IS bundled.
  // Keep the exact omitted set explicit, so a lost bundled dependency fails.
  assert.deepEqual(unbundled, ['node_modules/require-from-string']);
});

test('runtime closure comparison rejects stale, missing and transitive substitutions', () => {
  for (const mutate of [
    (lock) => { lock.packages['node_modules/pg'].version = '8.16.3'; },
    (lock) => { lock.packages['node_modules/pg-protocol'].integrity = `sha512-${'A'.repeat(86)}==`; },
    (lock) => { delete lock.packages['node_modules/pg-connection-string']; },
    (lock) => { delete lock.packages['node_modules/pg-cloudflare']; },
    (lock) => { lock.packages['node_modules/pg'].optionalDependencies = {}; },
    (lock) => { lock.packages['node_modules/pg/node_modules/pg-types'] = { ...lock.packages['node_modules/pg-types'] }; },
  ]) {
    const candidate = structuredClone(hostedLock);
    mutate(candidate);
    assert.throws(() => assertAligned(candidate));
  }
  assertAligned(hostedLock);
});
