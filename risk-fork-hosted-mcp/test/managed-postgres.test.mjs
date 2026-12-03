import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rootCertificates } from 'node:tls';
import test from 'node:test';
import { createBundledManagedFixture } from './managed-runtime-fixture.mjs';

// An explicit integration-test command, never a silent skip or DATABASE_URL fallback.
const connectionString = process.env.RISK_FORK_MANAGED_TEST_POSTGRES_URL;
assert.equal(process.env.RISK_FORK_MANAGED_TEST_CONFIRM_DISPOSABLE, 'YES_DELETE_DATA');
assert.ok(connectionString, 'a dedicated disposable PostgreSQL URL is required');
const url = new URL(connectionString);
assert.ok(['postgres:', 'postgresql:'].includes(url.protocol));
assert.ok(['127.0.0.1', '[::1]'].includes(url.hostname), 'only literal loopback is permitted');
assert.match(url.pathname, /^\/risk_fork_[a-z0-9_]*test$/);
assert.equal(url.search, '', 'query transport overrides are forbidden');
assert.equal(url.hash, '');
const ca = process.env.RISK_FORK_TEST_POSTGRES_TLS_CA;
assert.match(ca ?? '', /-----BEGIN CERTIFICATE-----/);
const bundlePath = process.env.RISK_FORK_HOSTED_TEST_BUNDLE_PATH;
if (bundlePath) assert.ok(isAbsolute(bundlePath), 'the test artifact override must be absolute');
const api = await import(bundlePath ? pathToFileURL(bundlePath).href : '../dist/runtime/index.mjs');
const tls = { ca };
const hash = `sha256:${'a'.repeat(64)}`;

test('actual bundled managed PostgreSQL assets, TLS, catalogs and stores', { timeout: 120_000 }, async (t) => {
  const suffix = randomBytes(8).toString('hex');
  const schemaName = `rf_bundle_${suffix}`;
  const deliverySchema = `rf_delivery_${suffix}`;
  const q = (name) => api.quotePostgresAuthorityIdentifier(name);
  const pool = await api.createPostgresAuthorityPool({ connectionString, requireTls: true, tls,
    maxConnections: 2, connectionTimeoutMs: 5000, statementTimeoutMs: 10_000 });
  let client; let store; let delivery;
  try {
    client = await api.acquirePostgresAuthorityClient(pool, { requireTls: true, verifiedClients: new WeakSet() });
    assert.equal((await client.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')).rows[0].ssl, true);
    const names = [schemaName, deliverySchema];
    assert.equal((await client.query('SELECT nspname FROM pg_namespace WHERE nspname = ANY($1::text[])', [names])).rowCount, 0);
    await t.test('wrong CA fails the real handshake and supplied pools cannot assert TLS provenance', async () => {
      assert.ok(rootCertificates.length > 0);
      assert.notEqual(rootCertificates[0].trim(), ca.trim());
      await assert.rejects(api.createPostgresManagedServiceStore({ connectionString, schemaName,
        tls: { ca: rootCertificates[0] }, connectionTimeoutMs: 5000 }), (error) =>
        ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT',
          'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'].includes(error.code));
      let connections = 0;
      const untrusted = { connect() { connections += 1; throw new Error('untrusted pool must not connect'); } };
      assert.throws(() => new api.PostgresManagedServiceStore({ pool: untrusted, requireTls: true }),
        { code: 'MANAGED_POSTGRES_TLS_POOL_UNTRUSTED' });
      await assert.rejects(api.migrateManagedServicePostgres({ pool: untrusted, requireTls: true }),
        { code: 'MANAGED_POSTGRES_TLS_POOL_UNTRUSTED' });
      const fixture = await createBundledManagedFixture(api);
      assert.throws(() => new api.PostgresWorkerDeliveryStore({ pool: untrusted, requireTls: true,
        controlPlane: fixture.controlPlane }), { code: 'WORKER_POSTGRES_TLS_POOL_UNTRUSTED' });
      await assert.rejects(api.createPostgresWorkerDeliveryStore({ pool: untrusted, requireTls: true,
        controlPlane: fixture.controlPlane }), { code: 'WORKER_POSTGRES_TLS_POOL_UNTRUSTED' });
      await assert.rejects(api.migratePostgresWorkerDelivery({ pool: untrusted, requireTls: true }),
        { code: 'WORKER_POSTGRES_TLS_POOL_UNTRUSTED' });
      assert.equal(connections, 0);
    });
    await t.test('relative SQL assets migrate both schemas and exact replay remains idempotent', async () => {
      const controlOptions = { connectionString, schemaName, requireTls: true, tls };
      const deliveryOptions = { connectionString, schemaName: deliverySchema, requireTls: true, tls, deploymentMode: 'local_test' };
      const migrated = await api.migrateManagedServicePostgres(controlOptions);
      assert.equal(migrated.migration_version, 4); assert.equal(migrated.production_qualified, false);
      assert.deepEqual(await api.migrateManagedServicePostgres(controlOptions), migrated);
      const migratedDelivery = await api.migratePostgresWorkerDelivery(deliveryOptions);
      assert.equal(migratedDelivery.migration_version, 1); assert.equal(migratedDelivery.production_qualified, false);
      assert.deepEqual(await api.migratePostgresWorkerDelivery(deliveryOptions), migratedDelivery);
    });
    await t.test('relative catalog asset and both migration-ledger attestations execute', async () => {
      for (const result of [await api.verifyPostgresControlPlaneAttestation(client, { schemaName }),
        await api.verifyPostgresWorkerDeliveryAttestation(client, { schemaName: deliverySchema })]) {
        assert.equal(result.catalog_verified, true); assert.equal(result.runtime_privileges_verified, false);
        assert.equal(result.production_qualified, false);
      }
      // Actual catalog mutations in rolled-back transactions, not fake query replies.
      await client.query('BEGIN');
      try {
        await client.query(`ALTER TABLE ${q(schemaName)}.managed_tenants ADD COLUMN unreviewed text`);
        await assert.rejects(api.verifyPostgresControlPlaneAttestation(client, { schemaName }),
          { code: 'MANAGED_POSTGRES_ATTESTATION_FAILED' });
      } finally { await client.query('ROLLBACK'); }
      await client.query('BEGIN');
      try {
        await client.query(`UPDATE ${q(deliverySchema)}.managed_worker_delivery_schema_migrations SET migration_hash = $1`, [hash]);
        await assert.rejects(api.verifyPostgresWorkerDeliveryAttestation(client, { schemaName: deliverySchema }),
          { code: 'WORKER_DELIVERY_POSTGRES_ATTESTATION_FAILED' });
      } finally { await client.query('ROLLBACK'); }
    });
    let controlPlane;
    await t.test('factory-owned CA-pinned store authenticates, admits, cancels and preserves replay', async () => {
      store = await api.createPostgresManagedServiceStore({ connectionString, schemaName, tls, connectionTimeoutMs: 5000 });
      const health = await store.health();
      assert.equal(health.ready, true); assert.equal(health.tls_ca_validated, true); assert.equal(health.migration_count, 4);
      assert.equal(health.runtime_privileges_verified, false, 'this smoke does not prove separated production roles');
      const fixture = await createBundledManagedFixture(api);
      const token = `rf_bundle_${'a'.repeat(40)}`;
      await client.query(`INSERT INTO ${q(schemaName)}.managed_tenants
        (tenant_id,status,daily_budget_micros,max_invocation_cost_micros,max_concurrent_invocations)
        VALUES ('tenant_alpha','active',1000000,500000,4)`);
      await client.query(`INSERT INTO ${q(schemaName)}.managed_api_keys
        (key_hash,key_id,tenant_id,scopes,not_before,expires_at)
        VALUES ($1,'bundle_key','tenant_alpha',$2::jsonb,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '10 minutes')`,
      [api.hashManagedApiKey(token), JSON.stringify(['invocations:write','invocations:read','invocations:cancel','audit:read'])]);
      const authenticator = api.createManagedAuthenticator({ store });
      controlPlane = api.createManagedRiskForkControlPlane({ config: fixture.config, store,
        providerRegistry: fixture.registry, requirePrincipal: authenticator.requirePrincipal });
      const principal = await authenticator.authenticate(`Bearer ${token}`, 'invocations:write');
      const admitted = await controlPlane.admitInvocation(principal, fixture.request);
      assert.equal(admitted.created, true);
      const input = { invocation_ref: admitted.invocation.invocation_ref, idempotency_key: 'bundle-pg-cancel-00001', reason_hash: hash };
      const canceled = await controlPlane.requestCancellation(principal, input);
      assert.equal(canceled.state, 'failed_closed'); assert.equal(canceled.actual_cost_micros, 0);
      assert.deepEqual(await controlPlane.requestCancellation(principal, input), canceled);
      assert.equal((await controlPlane.listAuditEvents(principal, input.invocation_ref))
        .filter((event) => event.event_type === 'cancellation_requested').length, 1);
      assert.deepEqual(fixture.created, [], 'no synthetic or external provider was dispatched');
    });
    await t.test('factory-owned delivery store persists, bounds and acknowledges exact records', async () => {
      delivery = await api.createPostgresWorkerDeliveryStore({ connectionString, schemaName: deliverySchema,
        requireTls: true, tls, controlPlane, connectionTimeoutMs: 5000 });
      const record = { schema: 'agoragentic.risk-fork.worker-delivery.v1', namespace: 'bundle:delivery', attempt_ref: hash,
        key_id: 'synthetic:key', iv: Buffer.alloc(12, 1).toString('base64url'),
        ciphertext: Buffer.from('synthetic ciphertext').toString('base64url'), tag: Buffer.alloc(16, 2).toString('base64url') };
      assert.equal(await delivery.insert(record, 1), true); assert.equal(await delivery.insert(record, 1), false);
      assert.deepEqual(await delivery.get(record.namespace, hash), { record, acknowledged: false });
      assert.deepEqual(await delivery.listPending(record.namespace, 10), [hash]);
      await assert.rejects(delivery.insert({ ...record, attempt_ref: `sha256:${'b'.repeat(64)}` }, 1), { code: 'WORKER_CAPACITY' });
      assert.equal(await delivery.acknowledge(record.namespace, hash, hash), true);
      assert.equal(await delivery.acknowledge(record.namespace, hash, hash), false);
      await assert.rejects(delivery.acknowledge(record.namespace, hash, `sha256:${'c'.repeat(64)}`), { code: 'WORKER_DELIVERY_ACK_REPLAY_MISMATCH' });
      assert.deepEqual(await delivery.listPending(record.namespace, 10), []);
    });
  } finally {
    try {
      await delivery?.close(); await store?.close();
      if (client) {
        // Only task-generated exact schema names, never a broad database reset.
        await client.query(`DROP SCHEMA IF EXISTS ${q(deliverySchema)} CASCADE`);
        await client.query(`DROP SCHEMA IF EXISTS ${q(schemaName)} CASCADE`);
        assert.equal((await client.query('SELECT nspname FROM pg_namespace WHERE nspname = ANY($1::text[])',
          [[schemaName, deliverySchema]])).rowCount, 0);
        t.diagnostic('Both task-owned schemas removed; no provider calls; production_qualified=false');
      }
    } finally { client?.release(); await pool.end(); }
  }
});
