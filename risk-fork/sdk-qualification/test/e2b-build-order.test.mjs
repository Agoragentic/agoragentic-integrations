import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { canonicalize, sha256Ref } from '../../src/canonical.mjs';

const source = fileURLToPath(new URL('../../', import.meta.url));
const placeholder = 'synthetic-placeholder';
const policy = { skip: process.platform === 'win32' && 'Windows evidence writes stay disabled' };

// Exercise the real package resolver, verifier and writer in a private consumer
// tree. The only SDK in this tree is an inert peer. Evaluation records the
// files visible at that instant. No operation can return a successful build.
async function fixture(t, { drift = false } = {}) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'rf-build-order-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'risk-fork');
  const dir = path.join(root, 'evidence');
  const sdk = path.join(root, 'node_modules/e2b');
  const marker = path.join(root, 'evaluated.json');
  await mkdir(dir, { mode: 0o700 });
  for (const entry of ['src', 'e2b-template', 'scripts/e2b-build-template.mjs',
    'scripts/e2b-evidence-platform.mjs', '../transaction-assurance/src/canonical.mjs']) {
    await cp(path.join(source, entry), path.join(app, entry), { recursive: true });
  }
  if (drift) await chmod(path.join(app, 'e2b-template/bin/run.mjs'), 0o600);
  await mkdir(path.join(sdk, 'dist'), { recursive: true });
  await writeFile(path.join(sdk, 'package.json'), JSON.stringify({
    name: 'e2b', version: '2.64.0', main: 'dist/index.js', type: 'commonjs',
  }));
  await writeFile(path.join(sdk, 'dist/index.js'), [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const root = path.resolve(__dirname, '../../..');",
    "const dir = path.join(root, 'evidence');",
    "const seen = fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]);",
    "fs.writeFileSync(path.join(root, 'evaluated.json'), JSON.stringify(seen), { flag: 'wx' });",
    drift ? "fs.appendFileSync(path.join(root, 'risk-fork/e2b-template/bin/run.mjs'), '\\n');" : '',
    'const builder = {};',
    "for (const op of ['fromNodeImage','setUser','makeDir','copyItems','runCmd','setWorkdir','setStartCmd']) {",
    '  builder[op] = () => builder;',
    '}',
    'exports.waitForFile = () => undefined;',
    'exports.Template = () => builder;',
    "exports.Template.build = () => { throw new Error('synthetic build boundary'); };",
  ].join('\n'));
  const load = (entry) => import(pathToFileURL(path.join(app, entry)).href);
  const { runE2BTemplateBuild } = await load('scripts/e2b-build-template.mjs');
  const { createE2BRuntimeSdkIntegrityVerifier } = await load('src/e2b-qualification.mjs');
  const pin = await createE2BRuntimeSdkIntegrityVerifier({ packageDirectory: sdk }).inspect();
  const env = {
    RISK_FORK_E2B_TEMPLATE_BUILD: '1',
    AGORAGENTIC_ALLOW_REAL_SPEND: '1',
    AGORAGENTIC_NO_SPEND: '0',
    E2B_API_KEY: placeholder,
    RISK_FORK_E2B_TEMPLATE_ALIAS: 'fixture-template',
    RISK_FORK_E2B_APPROVAL_REF: 'fixture-approval',
    RISK_FORK_E2B_RUN_REF: 'fixture-run',
    RISK_FORK_E2B_EVIDENCE_DIRECTORY: dir,
    RISK_FORK_E2B_SDK_INTEGRITY_HASH: pin.integrity_hash,
    RISK_FORK_E2B_MAX_COST_USD: '0.100000',
  };
  const approval = 'e2b-template-build-approval-' + sha256Ref(env.RISK_FORK_E2B_APPROVAL_REF).slice(7) + '.json';
  const attempt = 'e2b-template-build-attempt-' + sha256Ref(env.RISK_FORK_E2B_RUN_REF).slice(7) + '.json';
  const run = (override = {}) => runE2BTemplateBuild({ env: { ...env, ...override } });
  return { dir, marker, approval, attempt, run, pin };
}

test('build records both claims before SDK evaluation and preserves them on failure', policy, async (t) => {
  const { dir, marker, approval, attempt, run, pin } = await fixture(t);
  await assert.rejects(run(), /synthetic build boundary/);
  const raw = await readFile(path.join(dir, approval), 'utf8');
  assert.equal(raw.includes(placeholder), false);
  assert.equal(raw.includes('fixture-approval'), false);
  assert.equal(raw.includes('fixture-run'), false);
  const intent = JSON.parse(raw);
  assert.deepEqual(intent.sdk, pin);
  assert.equal(intent.provider_outcome, 'unknown');
  assert.equal(intent.attempt_intent_hash, sha256Ref({ ...intent, attempt_intent_hash: null }));
  assert.equal(raw, canonicalize(intent) + '\n');
  assert.equal(raw, await readFile(path.join(dir, attempt), 'utf8'));
  assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), [[approval, raw], [attempt, raw]]);
  await assert.rejects(run(), { code: 'E2B_TEMPLATE_BUILD_APPROVAL_ALREADY_USED' });
  assert.deepEqual((await readdir(dir)).sort(), [approval, attempt]);
});

test('a stale SDK pin spends neither claim and a prior approval prevents evaluation', policy, async (t) => {
  const { dir, marker, approval, run } = await fixture(t);
  await assert.rejects(run({ RISK_FORK_E2B_SDK_INTEGRITY_HASH: sha256Ref('wrong-sdk') }), /integrity/i);
  assert.deepEqual(await readdir(dir), []);
  await writeFile(path.join(dir, approval), 'prior', { mode: 0o400, flag: 'wx' });
  await assert.rejects(run(), { code: 'E2B_TEMPLATE_BUILD_APPROVAL_ALREADY_USED' });
  assert.deepEqual(await readdir(dir), [approval]);
  assert.equal(await readFile(path.join(dir, approval), 'utf8'), 'prior');
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('a runtime input changed during SDK evaluation stops before build with claims spent', policy, async (t) => {
  const { dir, approval, attempt, run } = await fixture(t, { drift: true });
  await assert.rejects(run(), /template inputs changed/);
  assert.deepEqual((await readdir(dir)).sort(), [approval, attempt]);
});
