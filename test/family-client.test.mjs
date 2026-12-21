import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createFamilyClient } from '../sdk/node/families.js';

test('local client keeps planner revisions and refuses redirects', async t => {
  const root = '11111111-1111-4111-8111-111111111111';
  const token = 'a'.repeat(40);
  const seen = [];
  const srv = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push([req.url, body && JSON.parse(body)]);
    if (req.url === '/v1/capabilities') {
      res.writeHead(302, { location: '/other' });
    }
    res.end('{}');
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const client = createFamilyClient({ token, port: srv.address().port });
  assert.throws(() => client.inspect('../'));
  assert.throws(() => createFamilyClient({ token: 'short' }));
  await client.list();
  await client.inspect(root);
  await client.propose(root, 7, { action: 'wait' });
  await client.control(root, root, 'pause');
  await assert.rejects(client.capabilities(), /302/);
  assert.deepEqual(seen, [
    ['/v1/families', ''], ['/v1/families/' + root, ''],
    ['/v1/families/' + root + '/proposals', { revision: 7, proposal: { action: 'wait' } }],
    ['/v1/families/' + root + '/actions', { target: root, action: 'pause' }],
    ['/v1/capabilities', ''],
  ]);
});
