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

const root = '11111111-1111-4111-8111-111111111111';
const target = '22222222-2222-4222-8222-222222222222';
const epoch = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

async function supervisor(t, reply) {
  const seen = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    seen.push([req.method, req.url, JSON.parse(body)]);
    reply(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { seen, client: createFamilyClient({ token: 'a'.repeat(40), port: server.address().port }) };
}

test('owner sends explicit reviewed state only on ordinary shared controls', async t => {
  const { client, seen } = await supervisor(t, res => res.end('{}'));
  const route = '/v1/families/' + root + '/actions';
  const review = { expectedRevision: 7, expectedWriter: epoch };
  for (const action of ['pause', 'resume', 'approve', 'release', 'retire']) {
    for (const options of [undefined, { expectedRevision: 7 }, review]) {
      await client.control(root, target, action, options);
      assert.deepEqual(seen.splice(0), [['POST', route, { target, action, ...options }]]);
    }
  }
  for (const options of [undefined, review, { expectedRevision: 0, expectedWriter: 'obsolete' }]) {
    await client.control(root, root, 'revoke', options);
    assert.deepEqual(seen.splice(0), [['POST', route, { target: root, action: 'revoke' }]]);
  }
  await client.control(root, target, 'pause', { ...review, action: 'retire', target: root });
  assert.deepEqual(seen.splice(0), [['POST', route, { target, action: 'pause', ...review }]]);
  for (const expectedRevision of [undefined, true, 0, -1, 1.1, '7', 2 ** 53]) {
    assert.throws(() => client.control(root, target, 'pause', { ...review, expectedRevision }), /revision/);
  }
  for (const expectedWriter of [null, 1, '', epoch.toUpperCase()]) {
    assert.throws(() => client.control(root, target, 'pause', { ...review, expectedWriter }), /epoch/);
  }
  assert.deepEqual(seen, []);
});

test('stale state and uncertain outcomes are surfaced once without replay or response leakage', async t => {
  let error;
  const { client, seen } = await supervisor(t, res => {
    if (error === null) return res.destroy();
    res.writeHead(400);
    res.end(error);
  });
  const act = () => client.control(root, target, 'resume', { expectedRevision: 4, expectedWriter: epoch });
  for (const code of ['stale_revision', 'writer_fenced', 'commit_unconfirmed', 'witness_unconfirmed']) {
    error = JSON.stringify({ error: code, extra: 'private' });
    await assert.rejects(act(), { code, message: 'Family operation denied (400) ' + code });
    assert.equal(seen.splice(0).length, 1);
  }
  for (error of ['{"error":"private"}', 'private', ' '.repeat(512) + '{"error":"stale_revision"}']) {
    await assert.rejects(act(), { message: 'Family operation denied (400)' });
    assert.equal(seen.splice(0).length, 1);
  }
  error = null;
  await assert.rejects(act());
  assert.equal(seen.length, 1);
});
