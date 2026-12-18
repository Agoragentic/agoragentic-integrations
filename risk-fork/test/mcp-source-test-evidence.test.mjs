import assert from 'node:assert/strict';
import test from 'node:test';

import { sha256Ref } from '../src/canonical.mjs';
import {
  RISK_FORK_MCP_SOURCE_TEST_TOOL_EVIDENCE_SCHEMA,
  createRiskForkMcpSourceTestToolEvidence,
  validateRiskForkMcpSourceTestToolEvidence,
} from '../src/mcp-source-test-evidence.mjs';

test('source-test tool evidence is a closed canonical zero-authority contract', () => {
  const input = {
    tool_name: 'risk_fork_private_staging_echo',
    arguments_hash: sha256Ref({ browser_ref: 'redacted-for-contract-test' }),
  };
  const evidence = createRiskForkMcpSourceTestToolEvidence(input);
  assert.equal(evidence.schema, RISK_FORK_MCP_SOURCE_TEST_TOOL_EVIDENCE_SCHEMA);
  assert.equal(evidence.phase, 'tools/call');
  assert.equal(evidence.source_test_only, true);
  assert.equal(evidence.external_network_calls, 0);
  assert.equal(evidence.protected_material_accesses, 0);
  assert.equal(evidence.spend_usd, 0);
  assert.equal(Object.isFrozen(evidence), true);
  assert.deepEqual(validateRiskForkMcpSourceTestToolEvidence(evidence), evidence);
  assert.equal(JSON.stringify(evidence).includes('credential'), false,
    'canonical contract must avoid secret-shaped field names that DLP rejects');
  assert.notEqual(createRiskForkMcpSourceTestToolEvidence({
    ...input,
    arguments_hash: sha256Ref({ other: true }),
  }).arguments_hash, evidence.arguments_hash);
});

test('source-test tool evidence rejects extra, malformed and credential-bearing values', () => {
  const base = createRiskForkMcpSourceTestToolEvidence({
    tool_name: 'risk_fork_private_staging_echo',
    arguments_hash: sha256Ref({ contract: 'base' }),
  });
  for (const mutation of [
    { schema: 'other' },
    { phase: 'prompts/get' },
    { source_test_only: false },
    { external_network_calls: 1 },
    { protected_material_accesses: 1 },
    { spend_usd: 0.01 },
    { arguments_hash: 'not-a-hash' },
    { tool_name: '' },
    { credential_access: true },
    { raw_arguments: {} },
  ]) {
    assert.throws(() => validateRiskForkMcpSourceTestToolEvidence({
      ...base,
      ...mutation,
    }), TypeError, JSON.stringify(mutation));
  }
  assert.throws(() => createRiskForkMcpSourceTestToolEvidence({ ...base }), TypeError);
  assert.throws(() => createRiskForkMcpSourceTestToolEvidence(base), TypeError);
});
