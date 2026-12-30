import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { investigationTool } from '../examples/investigate.mjs';

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const scope = { project_id: 'example', repo_id: 'shop' };
const input = { query: 'receipt', requirements: ['registration'] };
function fixture(overrides = {}) {
  const calls = [];
  const options = { ...scope, authorize: target => target.project_id === 'example' && target.repo_id === 'shop',
    readContext(request) {
      calls.push(request);
      const answer = { schema_version: 'ecf-core.investigation.v1', status: 'partial',
        boundary: { grants_authority: false }, missing: ['registration'], results: [] };
      return { ...answer, verified_consumption: { request_verified: true, request_sha256: hash(request),
        response_sha256: hash(answer), generation: 'active' } };
    },
    searchMemory(request) {
      calls.push(request);
      return { data: { retrieval: { mode: 'hybrid' }, items: [
        { ...scope, id: 'memory-1', title: 'Prior receipt', evidence_ids: ['evidence-1'],
          retrieval: { evidence_integrity: 'checked' }, metadata: { unselected: true } },
      ] } };
    },
  };
  const tool = investigationTool({ ...options, ...overrides });
  return { calls, options, run: (args = input, signal) => tool.execute('read', args, signal) };
}

test('conditionally retrieves only scoped, cited leads and rechecks the generation', async () => {
  const { run, calls } = fixture();
  const result = JSON.parse((await run()).content[0].text);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], calls[2]);
  assert.equal(calls[1].repo_id, scope.repo_id);
  assert.deepEqual(calls[1].alternatives, ['receipt registration']);
  assert.equal(result.status, 'partial');
  assert.equal(result.boundary.grants_authority, false);
  assert.deepEqual(result.advisory_history, [{ id: 'memory-1', title: 'Prior receipt', evidence_ids: ['evidence-1'] }]);
});

test('no model-selected root, scope, credentials or tool, even with an authorized host', async () => {
  const { run, calls } = fixture();
  for (const extra of [{ repo_id: 'other' }, { root: '/' }, { token: 'value' }, { name: 'other' },
    { follow: ['a','b','c','d'] }, { alternatives: ['a','b','c'] }, { requirements: [null] }]) {
    await assert.rejects(run({ ...input, ...extra }));
  }
  await assert.rejects(run(input, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(calls.length, 0);
});

test('rejects silent source or generation changes, stale digests and incomplete authorization', async () => {
  const { options } = fixture();
  for (const field of ['request_verified', 'request_sha256', 'response_sha256', 'generation']) {
    let n = 0;
    const bad = fixture({ readContext(request) {
      const result = options.readContext(request);
      if (++n === 2) result.verified_consumption[field] = 'changed';
      return result;
    } });
    await assert.rejects(bad.run(), /unavailable/);
  }
  for (const bad of [{ project_id: 'other' }, { repo_id: 'other' }, { evidence_ids: [] }, { retrieval: {} }]) {
    await assert.rejects(fixture({ searchMemory(req) {
      const result = options.searchMemory(req);
      Object.assign(result.data.items[0], bad);
      return result;
    } }).run(), /unavailable/);
  }
  let allowed = true;
  await assert.rejects(fixture({ authorize: () => allowed, searchMemory: req => {
    allowed = false;
    return options.searchMemory(req);
  } }).run(), /unavailable/);
  await assert.rejects(fixture({ authorize: () => Promise.resolve(true) }).run(), /unavailable/);
});

test('the existing Prime policy still blocks unconfigured tools and records only authorized results', async () => {
  const { createAgoragenticPrimeExtension } = await import('../index.mjs');
  const event = { type: 'tool_call', toolName: 'agoragentic_investigate', toolCallId: 'one', input };
  for (const enabled of [false, true]) {
    const handlers = new Map(), entries = [], tools = new Map();
    const pi = {
      on: (name, handler) => handlers.set(name, handler),
      registerTool: tool => tools.set(tool.name, tool),
      appendEntry: (type, data) => entries.push({ type, data }),
    };
    const policy = enabled ? { allowed_capabilities: ['tool.agoragentic_investigate'] } : {};
    createAgoragenticPrimeExtension({ policy })(pi);
    const { options, calls } = fixture();
    pi.registerTool(investigationTool(options));
    await handlers.get('session_start')({});
    const block = await handlers.get('tool_call')(event, { hasUI: false });
    if (!enabled) {
      assert.equal(block.block, true);
      assert.equal(calls.length, 0);
      continue;
    }
    assert.equal(block, undefined);
    const result = await tools.get(event.toolName).execute(event.toolCallId, input);
    await handlers.get('tool_result')({ ...event, result });
    assert.equal(entries.at(-1).type, 'agoragentic.evidence');
    assert.match(entries.at(-1).data.result_hash, /[a-f0-9]{64}/);
    assert.doesNotMatch(JSON.stringify(entries), /Prior receipt/);
  }
});
