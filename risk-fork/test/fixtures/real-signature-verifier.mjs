import { createPublicKey, verify as verifySignature } from 'node:crypto';

import { canonicalize } from '../../src/canonical.mjs';

export function verifyFixtureAuthorizationSignature(request, signature, publicKeyDer) {
  const publicKey = createPublicKey({
    key: Buffer.from(publicKeyDer, 'base64'),
    format: 'der',
    type: 'spki',
  });
  if (!verifySignature(
    null,
    Buffer.from(canonicalize(request), 'utf8'),
    publicKey,
    Buffer.from(signature, 'base64url'),
  )) {
    throw Object.assign(new Error('fixture authorization signature did not verify'), {
      code: 'FIXTURE_SIGNATURE_INVALID',
    });
  }
}
