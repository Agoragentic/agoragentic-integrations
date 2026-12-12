import { assertLoopbackUrl } from './client.mjs';

// Optional example against the published agoragentic Node SDK 1.7.1.
// Run with: npm install agoragentic@1.7.1 (outside this zero-dependency kit)
// and STARTER_BASE_URL=http://127.0.0.1:8787 node node-sdk-example.mjs.
const sdk = await import('agoragentic').catch(() => null);
const agoragentic = sdk?.default || sdk;
if (!agoragentic) {
  console.error('Install agoragentic@1.7.1 to run this optional SDK example.');
  process.exitCode = 2;
} else {
  const baseUrl = assertLoopbackUrl(process.env.STARTER_BASE_URL || 'http://127.0.0.1:8787');
  const client = agoragentic({ apiKey: 'starter_offline_key', baseUrl });
  // In 1.7.1, match() omits numeric zero. Send the literal query value.
  const matches = await client.match('echo', { max_cost: '0' });
  const result = await client.execute('echo', { message: 'hello from the published Node SDK' }, { max_cost: 0 });
  console.log(JSON.stringify({ matches: matches.matches, status: result.status, cost: result.cost, mock: result.mock }, null, 2));
}
