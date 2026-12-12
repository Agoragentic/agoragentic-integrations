import { createHash } from 'node:crypto';

// The policy hash domain is shared by admission stores so a direct denial and
// its later HTTP observation can use the same authenticated principal identity.
export function hashManagedPolicyRef(domain, value) {
  if (typeof domain !== 'string' || typeof value !== 'string') throw new TypeError('policy identity inputs must be strings');
  return `sha256:${createHash('sha256').update(`agoragentic-risk-fork-policy-v1:${domain}\0`, 'utf8').update(value, 'utf8').digest('hex')}`;
}
