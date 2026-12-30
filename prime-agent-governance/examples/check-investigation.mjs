// Explicit opt-in end-to-end check using trusted sibling source checkouts.
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { investigationTool } from './investigate.mjs';

const [ecfDir, memoryDir] = process.argv.slice(2);
if (!ecfDir || !memoryDir) throw Error('Provide the trusted ECF Core and Memory checkout paths.');
const require = createRequire(import.meta.url);
const { callMcpTool } = require(resolve(ecfDir, 'src/index.js'));
const { compileFresh } = require(resolve(ecfDir, 'src/freshness.js'));
const { scope, fixture } = require(resolve(memoryDir, 'evals/hybrid-retrieval.cjs'));
const { createProtocolState, dispatchRpc } = require(resolve(memoryDir, 'plugins/agoragentic-memory/src/mcp/transport.cjs'));
const root = mkdtempSync(join(tmpdir(), 'prime-investigation-'));
const env = fixture();
try {
  writeFileSync(join(root, 'agent.md'), 'Receipt [assigned to](task.md)');
  writeFileSync(join(root, 'task.md'), 'Review [evidenced by](cost.md)');
  writeFileSync(join(root, 'cost.md'), 'Recorded cost was USD 8.');
  writeFileSync(join(root, '.env'), 'PRIVATE_VALUE=never-share-fixture');
  await compileFresh(root);
  env.record('Receipt registration evidence');
  const rpc = createProtocolState();
  let id = 0, calls = 0;
  const send = (method, params) => dispatchRpc({ jsonrpc: '2.0', method, params,
    ...(!method.startsWith('notifications/') && { id: ++id }) }, rpc, { service: env.service });
  await send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  await send('notifications/initialized', {});
  const tool = investigationTool({ ...scope, authorize: (s, lane) => ['context','memory'].includes(lane) &&
    s.project_id === scope.project_id && s.repo_id === scope.repo_id,
    readContext: request => callMcpTool({ ...request, verifiedProjectRoot: root }),
    async searchMemory(args) {
      calls++;
      const response = await send('tools/call', { name: 'search', arguments: args });
      assert.equal(response.result.isError, false);
      return response.result.structuredContent;
    },
  });
  const input = { query: 'proof of purchase', follow: ['assigned_to', 'evidenced_by'] };
  const invoke = async phrase => JSON.parse((await tool.execute('test', { ...input, requirements: [phrase] })).content[0].text);
  const direct = await invoke('USD 8');
  assert.equal(direct.status, 'matched');
  assert.deepEqual(direct.results.map(s => s.path), ['agent.md', 'task.md', 'cost.md']);
  assert.equal(direct.results[2].quotes[0].quote, 'USD 8');
  assert.equal(calls, 0);
  const partial = await invoke('registration');
  assert.equal(partial.status, 'partial');
  assert.equal(partial.advisory_history[0].title, 'Receipt registration evidence');
  assert.equal(partial.advisory_history[0].evidence_ids.length, 1);
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(partial), /never-share-fixture/);
  writeFileSync(join(root, 'cost.md'), 'Revised fee.');
  await assert.rejects(invoke('USD 8'), /verified_context_unavailable/);
  console.log('PASS: two cited hops, exact quote, scoped Memory MCP fallback, unresolved evidence, blocked data and freshness refusal.');
} finally {
  await env.close();
  rmSync(root, { recursive: true, force: true });
}
