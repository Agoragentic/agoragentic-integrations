// Canonical reviewed evidence contract for the in-process source-test MCP
// child's `tools/call` result (#301).
//
// The contract deliberately carries no raw tool arguments, prompt/result text,
// credentials, keys, tokens or arbitrary provider data. It binds only the
// exact tool name and arguments digest and asserts the safe source-test facts
// with fixed zero counts. `protected_material_accesses` is the reviewed neutral
// name for any credential/key/token/authority-material read; this source-test
// contract permits exactly zero.
//
// The reviewed host-boundary DLP key-fingerprint scan rejects secret-shaped
// names. This closed contract is the canonical alternative to translating
// fixture output after the fact.

import { sha256Ref } from './canonical.mjs';
import {
  assertAllowedKeys,
  assertPlainObject,
  deepFreeze,
  requireOpaqueRef,
  requireSha256Ref,
} from './util.mjs';

export const RISK_FORK_MCP_SOURCE_TEST_TOOL_EVIDENCE_SCHEMA =
  'agoragentic.risk-fork.mcp-source-test-tool-evidence.v1';

const SOURCE_TEST_TOOL_EVIDENCE_KEYS = Object.freeze([
  'schema',
  'phase',
  'tool_name',
  'arguments_hash',
  'source_test_only',
  'external_network_calls',
  'protected_material_accesses',
  'spend_usd',
]);

export function createRiskForkMcpSourceTestToolEvidence(input = {}) {
  assertPlainObject(input, 'source-test tool evidence input');
  assertAllowedKeys(input, ['tool_name', 'arguments_hash'], 'source-test tool evidence input');
  if (Object.keys(input).length !== 2) {
    throw new TypeError('source-test tool evidence input requires tool_name and arguments_hash');
  }
  return validateRiskForkMcpSourceTestToolEvidence({
    schema: RISK_FORK_MCP_SOURCE_TEST_TOOL_EVIDENCE_SCHEMA,
    phase: 'tools/call',
    tool_name: input.tool_name,
    arguments_hash: input.arguments_hash,
    source_test_only: true,
    external_network_calls: 0,
    protected_material_accesses: 0,
    spend_usd: 0,
  });
}

export function validateRiskForkMcpSourceTestToolEvidence(value) {
  assertPlainObject(value, 'source-test tool evidence');
  assertAllowedKeys(value, SOURCE_TEST_TOOL_EVIDENCE_KEYS, 'source-test tool evidence');
  for (const key of SOURCE_TEST_TOOL_EVIDENCE_KEYS) {
    if (!Object.hasOwn(value, key)) {
      throw new TypeError(`source-test tool evidence is missing ${key}`);
    }
  }
  if (value.schema !== RISK_FORK_MCP_SOURCE_TEST_TOOL_EVIDENCE_SCHEMA
      || value.phase !== 'tools/call'
      || value.source_test_only !== true
      || value.external_network_calls !== 0
      || value.protected_material_accesses !== 0
      || value.spend_usd !== 0) {
    throw new TypeError('source-test tool evidence is invalid or claims protected authority');
  }
  return deepFreeze({
    schema: RISK_FORK_MCP_SOURCE_TEST_TOOL_EVIDENCE_SCHEMA,
    phase: 'tools/call',
    tool_name: requireOpaqueRef(value.tool_name, 'source-test tool evidence tool_name', {
      maxLength: 500,
    }),
    arguments_hash: requireSha256Ref(
      value.arguments_hash,
      'source-test tool evidence arguments_hash',
    ),
    source_test_only: true,
    external_network_calls: 0,
    protected_material_accesses: 0,
    spend_usd: 0,
  });
}

export function sha256RefForSourceTestToolEvidence(value) {
  return sha256Ref(validateRiskForkMcpSourceTestToolEvidence(value));
}
