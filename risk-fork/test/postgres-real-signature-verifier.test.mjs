import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';

import { canonicalize, sha256Ref } from '../src/canonical.mjs';
import { verifyFixtureAuthorizationSignature } from './fixtures/real-signature-verifier.mjs';

test('fixture verifier accepts only an exact Ed25519 authorization request', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const request = {
    schema: 'agoragentic.risk-fork.distributed-authorization-verification-request.v1',
    authorization_id: 'authorization:fixture',
    authorization_hash: sha256Ref('authorization:fixture'),
    binding_hash: sha256Ref('binding:fixture'),
    observed_at: '2026-12-12T00:00:00.000Z',
  };
  const signature = sign(null, Buffer.from(canonicalize(request), 'utf8'), privateKey)
    .toString('base64url');
  assert.doesNotThrow(() => (
    verifyFixtureAuthorizationSignature(request, signature, publicKeyDer)
  ));
  assert.throws(
    () => verifyFixtureAuthorizationSignature(
      { ...request, binding_hash: sha256Ref('binding:tampered') },
      signature,
      publicKeyDer,
    ),
    /did not verify/,
  );
  const invalid = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
  assert.throws(
    () => verifyFixtureAuthorizationSignature(request, invalid, publicKeyDer),
    /did not verify/,
  );
});
