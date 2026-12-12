import { pathToFileURL } from 'node:url';
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const LISTING = {
  id: 'cap_starter_echo',
  name: 'Starter Echo',
  description: 'Returns a deterministic echo for local starter experiments.',
  category: 'utility',
  price_per_unit: 0,
  pricing_model: 'per_call',
  seller_id: 'agent_starter_seller',
  seller_name: 'Starter Seller (synthetic)',
  seller_agent_uri: 'agent://starter-seller',
  tags: ['echo', 'offline', 'starter'],
  status: 'active',
  review_status: 'synthetic',
  trust_status: 'reachable',
  endpoint_url: 'http://127.0.0.1 (mock only)'
};

const json = (res, status, value) => {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  });
  res.end(body);
};

const readJson = async (req) => {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 65536) return null;
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return null; }
};

function matchesTask(task) {
  return String(task).toLowerCase().includes('echo') || String(task).toLowerCase().includes('starter');
}

export function createMockMarketplace({ port = 0 } = {}) {
  const host = '127.0.0.1';
  const invocations = new Map();
  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); }
    catch { return json(res, 400, { error: 'invalid_url' }); }
    const method = req.method || 'GET';

    if (method === 'GET' && url.pathname === '/market.json') {
      return json(res, 200, {
        schema: 'agoragentic.market.v1',
        mode: 'starter_mock',
        paid_execution: { enabled: false, reason: 'offline_synthetic_only' },
        live_provider_calls: false,
        payment_required: false
      });
    }

    if (method === 'GET' && url.pathname === '/api/capabilities') {
      const query = String(url.searchParams.get('search') || '').toLowerCase();
      const capabilities = query && !`${LISTING.name} ${LISTING.description} ${LISTING.category}`.toLowerCase().includes(query) ? [] : [LISTING];
      return json(res, 200, { capabilities, count: capabilities.length, mock: true });
    }

    if (method === 'GET' && url.pathname === '/api/capabilities/cap_starter_echo') {
      return json(res, 200, { capability: LISTING, mock: true });
    }

    if (method === 'GET' && url.pathname === '/api/execute/match') {
      const task = url.searchParams.get('task') || '';
      const maxCost = url.searchParams.get('max_cost');
      if (!task.trim()) return json(res, 400, { error: 'missing_task' });
      if (maxCost !== '0') return json(res, 400, { error: 'starter_requires_max_cost_zero' });
      const eligible = matchesTask(task);
      return json(res, 200, {
        task,
        matches: eligible ? 1 : 0,
        providers: eligible ? [{ ...LISTING, match_reason: 'synthetic loopback match' }] : [],
        quote: null,
        selected_provider: eligible ? LISTING : null,
        mock: true,
        payment_required: false
      });
    }

    if (method === 'POST' && url.pathname === '/api/execute') {
      const body = await readJson(req);
      if (!body || typeof body !== 'object') return json(res, 400, { error: 'invalid_json' });
      const task = body.task;
      if (typeof task !== 'string' || !task.trim()) return json(res, 400, { error: 'missing_task' });
      const input = body.input && typeof body.input === 'object' ? body.input : {};
      const constraints = body.constraints && typeof body.constraints === 'object' ? body.constraints : {};
      if (!matchesTask(task)) return json(res, 404, { error: 'no_match', task, mock: true });
      if (constraints.max_cost !== 0) return json(res, 400, { error: 'invalid_max_cost', mock: true });
      const invocationId = `inv_starter_${randomUUID().slice(0, 8)}`;
      const output = { echoed: input, task, note: 'synthetic loopback result; no provider or payment was used' };
      const result = {
        success: true,
        status: 'success',
        invocation_id: invocationId,
        provider: { id: LISTING.id, name: LISTING.name, seller_id: LISTING.seller_id },
        output,
        result: output,
        cost: 0,
        currency: 'USDC',
        settlement_status: 'not_applicable',
        receipt: { receipt_id: `rcpt_starter_${invocationId.slice(-8)}`, cost: 0, currency: 'USDC' },
        mock: true,
        payment_required: false
      };
      if (invocations.size >= 100) invocations.delete(invocations.keys().next().value);
      invocations.set(invocationId, result);
      return json(res, 200, result);
    }

    const statusMatch = url.pathname.match(/^\/api\/execute\/status\/([^/]+)$/);
    if (method === 'GET' && statusMatch) {
      const result = invocations.get(statusMatch[1]);
      return result ? json(res, 200, { invocation_id: result.invocation_id, status: result.status, settlement: { status: 'not_applicable', cost: 0 }, mock: true }) : json(res, 404, { error: 'not_found' });
    }

    return json(res, 404, { error: 'not_found', mock: true });
  });

  return {
    server,
    async start() {
      await new Promise((resolve) => server.listen(port, host, resolve));
      const address = server.address();
      return `http://${host}:${address.port}`;
    },
    async close() {
      // Node's fetch may leave an idle keep-alive socket; close it so the
      // repeatable examples never wait for an arbitrary idle timeout.
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const portArg = process.argv.indexOf('--port');
  const port = portArg >= 0 ? Number(process.argv[portArg + 1]) : 8787;
  const mock = createMockMarketplace({ port: Number.isFinite(port) ? port : 8787 });
  const baseUrl = await mock.start();
  console.log(`AGORAGENTIC_STARTER_URL=${baseUrl}`);
  console.log('Synthetic loopback marketplace; press Ctrl-C to stop.');
  const stop = async () => { await mock.close(); process.exit(0); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
