// Print reviewable, unsubmitted directory updates. No credentials or network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const read = file => readFileSync(new URL('../' + file, import.meta.url));
const profile = JSON.parse(read('docs/catalog-profile.json'));
const { documentation, agent_setup: setup } = profile.product;
assert.equal(documentation, 'https://agoragentic.com/build/');
assert.equal(setup, 'https://agoragentic.com/agent-setup.md');
assert.equal(profile.mcp.operational, false);
assert.equal(profile.mcp.command, null);
assert.equal(profile.mcp.remote_endpoint, null);
assert.equal(profile.mcp.npm_package, null);

const requests = [];
for (const channel of profile.channels) {
  const { id, status, url, artifact } = channel;
  const base = { id, status, url: url ?? null, submitted: false };
  if (/^legacy_direct_relay_(correction|withdrawal)_required$/.test(status)) {
    assert.equal(new URL(url).protocol, 'https:');
    const action = status.includes('withdrawal') ? 'withdraw' : 'correct_or_withdraw';
    const copy = id === 'jetbrains-junie-acp-staging'
      ? 'Remove the agoragentic-acp coding assistant entry and cached launch command. The source adapter provides protocol metadata only.'
      : 'Remove the legacy Agoragentic direct relay, automatic install instructions, launch commands and credential prompts. If a directory requires a runnable package, withdraw this listing.';
    requests.push({ ...base, action, copy: copy + ' Direct developers to ' + documentation });
  } else if (status === 'ready_for_submission' || status === 'active_needs_metadata_refresh') {
    const bytes = read(artifact);
    requests.push({
      ...base, action: status === 'ready_for_submission' ? 'submit_for_review' : 'correct_metadata',
      artifact, sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }
}
assert.equal(new Set(requests.map(r => r.id)).size, requests.length);
console.log(JSON.stringify({
  schema: 'agoragentic.directory-review.v1', external_write_authorized: false,
  documentation, setup, requests,
}, null, 2));
