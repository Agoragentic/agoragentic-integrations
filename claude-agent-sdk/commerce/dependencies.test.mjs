import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { composeHarnessEvidence } from './harness-evidence.mjs';

test('the installed Harness resolves the reviewed patched WebSocket dependency', () => {
  const consumer = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const version = consumer.devDependencies['agoragentic-harness-core'];
  assert.equal(version, '0.4.3');
  assert.equal(consumer.overrides[`agoragentic-harness-core@${version}`].ws, '8.23.0');
  const entry = import.meta.resolve('agoragentic-harness-core');
  const harness = JSON.parse(readFileSync(new URL('../package.json', entry), 'utf8'));
  assert.equal(harness.version, version);
  assert.equal(harness.dependencies.ws, '8.23.0');
  const harnessRequire = createRequire(entry);
  const consumerRequire = createRequire(import.meta.url);
  assert.equal(harnessRequire('ws/package.json').version, '8.23.0');
  assert.equal(harnessRequire.resolve('ws'), consumerRequire.resolve('ws'));
});

test('installed Harness composes fixture evidence satisfying its exported schemas', async () => {
  const run = spawnSync(process.env.ADAPTER_CONFORMANCE_PYTHON || 'python',
    [fileURLToPath(new URL('./demo.py', import.meta.url))], { encoding: 'utf8', timeout: 10000 });
  assert.equal(run.status, 0, run.stderr);
  const evidence = JSON.parse(run.stdout);
  const before = structuredClone(evidence);
  const { proof, receipt, policyDecision } = await composeHarnessEvidence(evidence);
  const ajv = new Ajv({ allErrors: true });
  addFormats(ajv);
  const schema = name => JSON.parse(readFileSync(fileURLToPath(import.meta.resolve(
    `agoragentic-harness-core/schema/${name}.v1.json`)), 'utf8'));
  ajv.addSchema(schema('harness-evaluation'));
  for (const [name, value] of [['local-proof', proof], ['local-receipt', receipt]]) {
    const validate = ajv.compile(schema(name));
    assert.equal(validate(value), true, JSON.stringify(validate.errors));
  }
  assert.deepEqual(evidence, before);
  assert.equal(receipt.spend.amount_usdc, 0);
  assert.equal(receipt.settlement_status, 'not_settlement_receipt');
  assert.equal(receipt.evidence.recorded_fixture_effects, 1);
  assert.equal(receipt.evidence.independent_verification, false);
  assert.deepEqual(receipt.evidence.local_artifacts, []);
  for (const value of Object.values(receipt.receipt_boundary)) assert.equal(value, false);
  assert.ok(policyDecision);
});
