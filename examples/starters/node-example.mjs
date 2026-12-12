import { createMockMarketplace } from './mock-marketplace.mjs';
import { request } from './client.mjs';

const ownMock = !process.env.STARTER_BASE_URL;
const mock = ownMock ? createMockMarketplace() : null;
const baseUrl = process.env.STARTER_BASE_URL || await mock.start();
try {
  const discovered = await request(baseUrl, '/api/capabilities?search=echo');
  const match = await request(baseUrl, '/api/execute/match?task=echo&max_cost=0');
  const execution = await request(baseUrl, '/api/execute', {
    method: 'POST',
    body: { task: 'echo', input: { message: 'hello from Node' }, constraints: { max_cost: 0 } }
  });
  console.log(JSON.stringify({ language: 'node', discovered: discovered.capabilities.length, matches: match.matches, status: execution.status, cost: execution.cost, output: execution.output.echoed.message }, null, 2));
} finally {
  if (mock) await mock.close();
}
