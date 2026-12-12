import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { sha256Ref } from '../../src/canonical.mjs';
import { createManagedAuthenticator, hashManagedApiKey } from '../src/auth.mjs';
import { createManagedServiceConfig } from '../src/config.mjs';
import { createManagedRiskForkControlPlane } from '../src/control-plane.mjs';
import { createManagedProviderRegistry } from '../src/provider-registry.mjs';
import { createManagedRequestPolicy } from '../src/request-policy.mjs';
import { migrateManagedServicePostgres } from '../src/postgres-migrator.mjs';
import { createPostgresManagedServiceStore, PostgresManagedServiceStore } from '../src/postgres-store.mjs';
import { migratePostgresManagedTelemetry } from '../src/postgres-telemetry-migrator.mjs';
import { createPostgresManagedTelemetryStore } from '../src/postgres-telemetry-store.mjs';
import { hashManagedPolicyRef } from '../src/telemetry-identity.mjs';
import { invocationRequest, TestProvider, TEST_TOKEN, OTHER_TOKEN } from './helpers.mjs';

const connectionString = process.env.RISK_FORK_MANAGED_TEST_POSTGRES_URL;
const skip = !connectionString;
if (skip && process.env.RISK_FORK_MANAGED_REQUIRE_POSTGRES_TESTS === '1') throw new Error('Direct budget persistence requires disposable PostgreSQL');
if (connectionString) {
  const url = new URL(connectionString);
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
  assert.equal(url.pathname, '/risk_fork_managed_test');
  assert.equal(process.env.RISK_FORK_MANAGED_TEST_CONFIRM_DISPOSABLE, 'YES_DELETE_DATA');
}
const qid = (value) => { assert.match(value, /^[a-z_][a-z0-9_]*$/); return `"${value}"`; };
const wrap = (pool, hook) => ({ async connect() {
  const client = await pool.connect();
  return { release: () => client.release(), query: (sql, args) => hook(client, sql, args) };
} });

async function fixture(t, injected = false) {
  const id = randomUUID().replaceAll('-', ''), schemaName = `direct_source_${id}`, telemetryName = `direct_telemetry_${id}`;
  const s = qid(schemaName), ts = qid(telemetryName), tls = { ca: process.env.RISK_FORK_TEST_POSTGRES_TLS_CA, rejectUnauthorized: true };
  assert.equal(typeof tls.ca, 'string');
  const pool = new pg.Pool({ connectionString, ssl: tls, max: 8 }), telemetryStores = [];
  let source;
  t.after(async () => {
    const errors = [];
    for (const close of [() => source?.flushBudgetDenials(), () => source?.close(),
      ...telemetryStores.map((store) => () => store.close()),
      () => pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`), () => pool.query(`DROP SCHEMA IF EXISTS ${ts} CASCADE`),
      () => pool.end()]) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Direct budget fixture cleanup failed');
  });
  assert.equal((await pool.query('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()')).rows[0].ssl, true);
  await migrateManagedServicePostgres({ pool, schemaName, requireTls: false });
  await pool.query(`INSERT INTO ${s}.managed_tenants (tenant_id,status,daily_budget_micros,max_invocation_cost_micros,max_concurrent_invocations)
    VALUES ('tenant_alpha','active',75000,50000,4)`);
  for (const [key, token] of [['key_alpha', TEST_TOKEN], ['key_secondary', OTHER_TOKEN]]) {
    await pool.query(`INSERT INTO ${s}.managed_api_keys (key_hash,key_id,tenant_id,scopes,not_before,expires_at)
      VALUES ($1,$2,'tenant_alpha','["invocations:write"]',clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour')`,
    [hashManagedApiKey(token), key]);
  }
  const options = { pool, schemaName: telemetryName, requireTls: false, disposableDb: true, lifecycle: true, metrics: true, metricVersion: 5,
    limits: { maxEvents: 100, maxEventsPerTenant: 100, leaseMs: 1000, retryMs: 200, retentionMs: 1000 },
    metricSettings: { maxSources: 100, maxSourcesPerTenant: 100, maxWindows: 100, maxWindowsPerTenant: 100,
      maxAlerts: 100, maxAlertsPerTenant: 100, rules: [{ rule_id: 'budget_denied', threshold: 1, window_ms: 86400000 }] } };
  await migratePostgresManagedTelemetry(options);
  const make = async (extra = {}) => {
    const store = await createPostgresManagedTelemetryStore({ ...options, ...extra }); telemetryStores.push(store); return store;
  };
  const directStore = await make(), httpStore = await make();
  const f = { pool, s, ts, make, directStore, httpStore, packets: [], completed: [], onQuery: null,
    append: (packet, opts) => directStore.append(packet, opts) };
  const recordBudgetDenial = async (packet, opts) => {
    f.packets.push(packet);
    const result = await f.append(packet, opts);
    f.completed.push('direct'); return result;
  };
  source = injected ? new PostgresManagedServiceStore({ schemaName, requireTls: false, recordBudgetDenial,
    pool: wrap(pool, (client, sql, args) => f.onQuery ? f.onQuery(client, sql, args) : client.query(sql, args)) })
    : await createPostgresManagedServiceStore({ connectionString, schemaName, tls: { ca: tls.ca }, recordBudgetDenial });
  const authenticator = createManagedAuthenticator({ store: source });
  const registry = createManagedProviderRegistry([{ provider: new TestProvider(), enabled: true, adapter_digest: sha256Ref('direct telemetry fixture'),
    qualification_class: 'local_test', qualification_receipt_hash: sha256Ref('synthetic only'), tenant_ids: ['tenant_alpha'],
    verify_resource_binding: async () => false, verify_cleanup_evidence: async () => false, verify_recovery_absence: async () => false }]);
  const control = createManagedRiskForkControlPlane({ store: source, requirePrincipal: authenticator.requirePrincipal, providerRegistry: registry,
    config: createManagedServiceConfig({ enabled: true, environment: 'local_test' }) });
  const principal = await authenticator.authenticate(`Bearer ${TEST_TOKEN}`, 'invocations:write');
  const policy = createManagedRequestPolicy({ readControl: async () => ({ enabled: true, epoch: 0 }),
    consumeRateLimit: async () => ({ allowed: true, retry_after_seconds: 0 }), observeBudgetDenials: true,
    recordTelemetry: async (packet, opts) => {
      const result = await httpStore.append(packet, opts);
      if (packet.outcome === 'budget_limited') { f.httpPacket = packet; f.completed.push('http'); }
      return result;
    } });
  const snapshot = async () => Object.fromEntries(await Promise.all(['managed_invocations', 'managed_usage_buckets', 'managed_audit_events']
    .map(async (table) => [table, (await pool.query(`SELECT * FROM ${s}.${table} ORDER BY 1,2`)).rows])));
  return Object.assign(f, { source, control, principal, policy, snapshot });
}

for (const cap of ['invocation', 'daily']) for (const ordering of ['direct-first', 'http-first', 'lost-commit-ack']) {
  test(`PG16 ${cap} denial persists one event/count/alert through ${ordering}`, { skip, timeout: 90000 }, async (t) => {
    const f = await fixture(t);
    if (cap === 'daily') await f.control.admitInvocation(f.principal,
      invocationRequest({ idempotency_key: 'daily-first-00000001', estimated_cost_micros: 40000 }));
    const before = await f.snapshot();
    let release, lostCommits = 0;
    if (ordering === 'http-first') {
      const gate = new Promise((resolve) => { release = resolve; });
      f.append = async (packet, opts) => { await gate; return f.directStore.append(packet, opts); };
    }
    if (ordering === 'lost-commit-ack') {
      let armed = false;
      const unreliable = await f.make({ pool: wrap(f.pool, async (client, sql, args) => {
        const result = await client.query(sql, args);
        if (armed && sql === 'COMMIT') { armed = false; lostCommits += 1; throw new Error('synthetic lost COMMIT acknowledgement'); }
        return result;
      }) });
      f.append = (packet, opts) => { armed = true; return unreliable.append(packet, opts); };
    }
    const decision = await f.policy.beforeMutation({ principal: f.principal, routeClass: 'admission' });
    let denied;
    try {
      await assert.rejects(f.control.admitInvocation(f.principal, invocationRequest({ idempotency_key: 'denied-second-00000001',
        estimated_cost_micros: cap === 'daily' ? 40000 : 100000 })), (error) => {
        denied = error; return error.status === 429 && error.code === (cap === 'daily' ? 'DAILY_BUDGET_EXCEEDED' : 'INVOCATION_BUDGET_EXCEEDED');
      });
      if (ordering !== 'http-first') assert.equal((await f.source.flushBudgetDenials()).settled, true);
      if (ordering === 'lost-commit-ack') {
        assert.equal(lostCommits, 1);
        assert.equal(f.source.budgetDenialHealth().failed, 1);
        assert.equal(f.source.budgetDenialHealth().recorded, 0);
        assert.equal((await f.pool.query(`SELECT count(*)::int AS n FROM ${f.ts}.telemetry_events WHERE outcome='budget_limited'`)).rows[0].n, 1);
      }
      assert.equal(f.policy.observeAdmissionDenial(decision, denied), true);
      assert.equal((await f.policy.flushTelemetry()).settled, true);
    } finally { release?.(); }
    assert.equal((await f.source.flushBudgetDenials()).settled, true);
    assert.equal(f.packets.length, 1); assert.deepEqual(f.httpPacket, f.packets[0]);
    if (ordering !== 'lost-commit-ack') assert.deepEqual(f.completed, ordering === 'direct-first' ? ['direct', 'http'] : ['http', 'direct']);
    assert.deepEqual(await f.snapshot(), before, 'denial and its recording do not reserve or mutate admission');
    const packet = f.packets[0];
    assert.equal((await f.pool.query(`SELECT count(*)::int AS n FROM ${f.ts}.telemetry_events WHERE event_ref=$1`, [packet.event_ref])).rows[0].n, 1);
    assert.equal((await f.pool.query(`SELECT count(*)::int AS n FROM ${f.ts}.telemetry_metric_sources WHERE event_ref=$1`, [packet.event_ref])).rows[0].n, 1);
    const metrics = await f.httpStore.readMetrics({ tenant_hash: packet.tenant_hash });
    assert.equal(metrics.windows.length, 1); assert.equal(metrics.windows[0].count, 1);
    const alerts = (await f.pool.query(`SELECT payload FROM ${f.ts}.telemetry_metric_alerts`)).rows;
    assert.equal(alerts.length, 1); assert.equal(alerts[0].payload.production_qualified, false);
    await assert.rejects(f.httpStore.append({ ...packet, duration_ms: packet.duration_ms + 1 }), { code: 'TELEMETRY_EVENT_CONFLICT' });
    assert.equal(denied.status, 429);
  });
}

for (const barrier of ['before-credential-check', 'during-credential-check']) {
  test(`PG16 telemetry binds the actually checked key when input changes ${barrier}`, { skip, timeout: 90000 }, async (t) => {
    const f = await fixture(t, true), original = f.source.admitInvocation.bind(f.source);
    let mutable, changed = false;
    f.source.admitInvocation = (input) => { mutable = { ...input }; return original(mutable); };
    f.onQuery = async (client, sql, args) => {
      const result = await client.query(sql, args);
      const target = barrier === 'before-credential-check' ? 'lock_managed_tenant_update' : 'lock_managed_api_key_share';
      if (mutable && !changed && sql.includes(target)) {
        changed = true;
        await delay(60);
        mutable.key_id = 'key_secondary'; mutable.key_hash = hashManagedApiKey(OTHER_TOKEN);
      }
      return result;
    };
    const before = await f.snapshot();
    await assert.rejects(f.control.admitInvocation(f.principal, invocationRequest()), { code: 'INVOCATION_BUDGET_EXCEEDED' });
    await f.source.flushBudgetDenials();
    assert.equal(changed, true); assert.equal(f.packets.length, 1);
    assert.equal(f.packets[0].key_hash, hashManagedPolicyRef('key', barrier === 'before-credential-check' ? 'key_secondary' : 'key_alpha'));
    assert.ok(f.packets[0].duration_ms >= 50, 'measured interval includes the actual awaited store work');
    assert.deepEqual(await f.snapshot(), before);
  });
}

test('TLS factory rejects invalid durable recorder before allocating a pool', async () => {
  await assert.rejects(createPostgresManagedServiceStore({ connectionString: 'invalid', recordBudgetDenial: 'not-a-function' }),
    (error) => error instanceof TypeError && /recordBudgetDenial/.test(error.message));
});
