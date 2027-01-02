import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const agoragentic = require('../sdk/node/index.js');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

for (const redirectStatus of [302, 307]) {
  test(`source SDK body request rejects redirect ${redirectStatus} and does not forward the body`, async (t) => {
    let destinationRequests = 0;
    let destinationBody = '';
    const destination = http.createServer(async (request, response) => {
      destinationRequests += 1;
      for await (const chunk of request) destinationBody += chunk;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
    const destinationUrl = await listen(destination);
    t.after(() => destination.close());

    const source = http.createServer(async (request, response) => {
      for await (const chunk of request) void chunk;
      response.writeHead(redirectStatus, { Location: `${destinationUrl}/redirected` });
      response.end();
    });
    const sourceUrl = await listen(source);
    t.after(() => source.close());

    const client = agoragentic({ baseUrl: sourceUrl });
    await assert.rejects(
      () => client.invoke('cap_redirect_boundary', { selected: 'synthetic-body' }),
      /fetch failed|redirect/i,
    );
    assert.equal(destinationRequests, 0);
    assert.equal(destinationBody, '');
  });
}
