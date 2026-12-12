export function assertLoopbackUrl(baseUrl) {
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.username || parsed.password) {
    throw new Error('starter examples accept only an unauthenticated http://127.0.0.1 loopback URL');
  }
  return parsed.href.replace(/\/$/, '');
}

export async function request(baseUrl, path, { method = 'GET', body } = {}) {
  const safeBaseUrl = assertLoopbackUrl(baseUrl);
  const response = await fetch(`${safeBaseUrl}${path}`, {
    method,
    redirect: 'error',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(`${method} ${path} failed (${response.status}): ${JSON.stringify(payload)}`);
  return payload;
}

export async function runLoopbackExample(baseUrl) {
  const market = await request(baseUrl, '/market.json');
  const discovery = await request(baseUrl, '/api/capabilities?search=echo');
  const match = await request(baseUrl, '/api/execute/match?task=echo&max_cost=0');
  const execution = await request(baseUrl, '/api/execute', {
    method: 'POST',
    body: { task: 'echo', input: { message: 'hello from the starter kit' }, constraints: { max_cost: 0 } }
  });
  const status = await request(baseUrl, `/api/execute/status/${encodeURIComponent(execution.invocation_id)}`);
  return { market, discovery, match, execution, status };
}
