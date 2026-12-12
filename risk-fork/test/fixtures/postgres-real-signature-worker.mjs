import { once } from 'node:events';

import { PostgresDistributedCommitAuthority } from '../../src/adapters/postgres-authority.mjs';
import { sha256Ref } from '../../src/canonical.mjs';
import { verifyFixtureAuthorizationSignature } from './real-signature-verifier.mjs';

const [input] = await once(process, 'message');

async function exchange(message) {
  const reply = once(process, 'message', { signal: AbortSignal.timeout(15_000) });
  process.send(message);
  const [response] = await reply;
  return response;
}

const authority = new PostgresDistributedCommitAuthority({
  connectionString: process.env.RISK_FORK_TEST_POSTGRES_URL,
  authorityId: input.authority_id,
  schemaName: input.schema_name,
  verifyAuthorizationIntegrity: async (request) => {
    const { signature } = await exchange({ type: 'sign', request });
    verifyFixtureAuthorizationSignature(request, signature, input.public_key_der);
    return {
      schema: 'agoragentic.risk-fork.distributed-authorization-verification.v1',
      status: 'verified',
      verification_request_hash: request.verification_request_hash,
      authorization_id: request.authorization_id,
      authorization_ref: request.authorization_ref,
      authorization_hash: request.authorization_hash,
      binding_hash: input.signature_mode === 'tampered_envelope'
        ? sha256Ref('fixture:tampered-envelope')
        : request.binding_hash,
      signature_status: 'verified',
      integrity_status: 'verified',
      exact_binding_status: 'verified',
      evidence_ref: 'fixture-real-ed25519:authorization',
      evidence_hash: sha256Ref({
        schema: 'fixture-real-ed25519-evidence.v1',
        verification_request_hash: request.verification_request_hash,
        signature_hash: sha256Ref(signature),
        public_key_hash: sha256Ref(input.public_key_der),
      }),
    };
  },
});

try {
  await authority.initialize();
  await exchange({ type: 'ready' });
  const operation = await authority.runCommit(input.request, {
    claimant_ref: input.claimant_ref,
    verifyUnderReservation: async (request) => ({
      schema: 'agoragentic.risk-fork.distributed-final-gate-verification.v1',
      status: 'verified',
      request_hash: request.request_hash,
      authority_request_hash: request.authority_request_hash,
      governance_hash: request.governance_hash,
    }),
    performEffect: ({ effect_key: effectKey }) => {
      process.send({ type: 'effect_invoked', effect_key: effectKey });
      return { outcome: 'real-signature-worker-effect', effect_key: effectKey };
    },
  });
  process.send({ type: 'finished', ok: true, status: operation.status, idempotent: operation.idempotent });
} catch (error) {
  process.send({
    type: 'finished',
    ok: false,
    code: error?.code ?? error?.name ?? 'UNKNOWN',
  });
} finally {
  await authority.close();
  process.disconnect();
}
