import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMockMarketplace } from './mock-marketplace.mjs';
import { runLoopbackExample } from './client.mjs';

const mock = createMockMarketplace();
const baseUrl = await mock.start();
const starterDir = fileURLToPath(new URL('.', import.meta.url));
function runChild(command, args, url = baseUrl) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: starterDir, env: { ...process.env, STARTER_BASE_URL: url }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), 10000);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`${command} exited ${code}: ${stderr}`));
      else resolve(stdout);
    });
  });
}
try {
  const result = await runLoopbackExample(baseUrl);
  assert.equal(result.market.paid_execution.enabled, false);
  assert.equal(result.discovery.capabilities[0].price_per_unit, 0);
  assert.equal(result.match.matches, 1);
  assert.equal(result.execution.cost, 0);
  assert.equal(result.execution.payment_required, false);
  assert.equal(result.status.status, 'success');
  const example = result.execution.output.echoed.sample;
  assert.deepEqual(example.sources, ['Cedar · 8 Dec', 'Cedar · 15 Dec']);
  assert.match(example.summary, /#42 changed from Under review to Checks failed/);
  assert.equal(example.suggested_check_utc, '2026-12-22T10:00:00Z');
  assert.equal(example.kind, 'fictional');
  assert.equal(example.scheduled, false);
  assert.equal(example.provider_calls, 0);
  assert.equal(example.cost, 0);

  assert.equal(mock.server.address().address, '127.0.0.1');
  const remote = 'https://example.invalid';
  await assert.rejects(runChild(process.execPath, ['node-example.mjs'], remote), /loopback URL/);
  for (const path of ['/api/execute/match?max_cost=0', '/api/execute/match?task=echo', '/api/execute/match?task=echo&max_cost=1']) {
    assert.equal((await fetch(baseUrl + path)).status, 400);
  }
  for (const body of [{}, { task: 'echo' }, ...[-1, 1, 'invalid', null].map(max_cost => ({ task: 'echo', constraints: { max_cost } }))]) {
    const response = await fetch(baseUrl + '/api/execute', { method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 400);
  }
  const node = await runChild(process.execPath, ['node-example.mjs']);
  assert.match(node, /"status": "success"/);

  const python = process.platform === 'win32' ? 'python' : 'python3';
  try {
    const output = await runChild(python, ['python-example.py']);
    assert.match(output, /"status": "success"/);
    await assert.rejects(runChild(python, ['python-example.py'], remote), /loopback URL/);
    console.log('PASS node + Python offline examples');
  } catch (error) {
    if (error.code === 'ENOENT') console.log('PASS Node offline example (Python unavailable; skipped)');
    else throw error;
  }
} finally {
  await mock.close();
}
