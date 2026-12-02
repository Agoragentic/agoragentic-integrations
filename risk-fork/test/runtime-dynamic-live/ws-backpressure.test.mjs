// Provider-free regression for GHSA-37g9-w4hg-h9qr. Only bounded loopback traffic.
// Resolve from real consumers without importing/initializing wallet SDKs.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import test from 'node:test';

const local = createRequire(new URL('../../examples/runtime-dynamic/live/package.json', import.meta.url));
const lock = local('./package-lock.json');
const consumers = [
  ['@walletconnect/jsonrpc-ws-connection', '7.5.14'],
  ['viem', '8.23.0'],
  ['@dynamic-labs-wallet/forward-mpc-client', '8.23.0'],
];
const resolved = consumers.map(([name, expected]) => {
  const consumer = createRequire(local.resolve(name));
  return {name, expected, consumer, WebSocket: consumer('ws')};
});
const pendingPongLimit = 60;

test('every locked and consumer-resolved ws stays patched within its original major', () => {
  for (const {name, expected, consumer} of resolved) {
    assert.equal(consumer('ws/package.json').version, expected, name);
  }
  const copies = Object.entries(lock.packages).filter(([name]) => name.endsWith('node_modules/ws'));
  assert.equal(copies.length, 2, 'review changes to the locked WebSocket graph');
  for (const [name, metadata] of copies) {
    const expected = name.includes('@walletconnect/jsonrpc-ws-connection/') ? '7.5.14' : '8.23.0';
    assert.equal(metadata.version, expected, name);
  }
});

async function loopbackPair(t, WebSocket) {
  const server = new WebSocket.Server({host: '127.0.0.1', port: 0, perMessageDeflate: false});
  let client;
  t.after(async () => {
    client?.terminate();
    for (const peer of server.clients) peer.terminate();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  await once(server, 'listening');
  const connected = once(server, 'connection');
  client = new WebSocket(`ws://127.0.0.1:${server.address().port}`, {
    followRedirects: false, perMessageDeflate: false,
  });
  await once(client, 'open');
  const [peer] = await connected;
  return {client, peer};
}

// WalletConnect uses ws 7 while viem and Dynamic use ws 8. Test both actual copies.
for (const {name, WebSocket} of resolved.slice(0, 2)) {
  test(`${name}: healthy automatic pongs release the pending budget`, {timeout: 10000}, async t => {
    const {client, peer} = await loopbackPair(t, WebSocket);
    for (let i = 0; i < pendingPongLimit + 2; i++) {
      const pong = once(peer, 'pong');
      peer.ping(Buffer.from([i]));
      const [payload] = await pong;
      assert.deepEqual(payload, Buffer.from([i]));
    }
    assert.equal(client.readyState, WebSocket.OPEN, 'budget counts pending, not lifetime pongs');
  });

  test(`${name}: automatic-pong cap terminates a backpressured client`, {timeout: 10000}, async t => {
    const {client, peer} = await loopbackPair(t, WebSocket);
    let pongs = 0;
    const originalPong = client.pong;
    client.pong = function (...args) { pongs++; return originalPong.apply(this, args); };
    // Per-connection seam: real incoming frames, deterministically held outgoing writes.
    // Only 61 one-byte pings; no unbounded flood or memory-pressure threshold.
    client._socket.cork();
    const closed = once(client, 'close');
    for (let i = 0; i <= pendingPongLimit; i++) {
      const ping = once(client, 'ping');
      peer.ping(Buffer.from([i]));
      await ping;
      if (i < pendingPongLimit) assert.equal(client.readyState, WebSocket.OPEN);
    }
    assert.notEqual(client.readyState, WebSocket.OPEN, 'saturated pong queue must terminate');
    assert.equal(pongs, pendingPongLimit, 'no automatic pong may exceed the pending cap');
    const [code] = await closed;
    assert.equal(code, 1006);
  });
}
