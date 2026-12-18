// Repository-only teaching example. All effects and evidence are synthetic.
// The caller owns reconciliation. explain-run never authorizes a retry.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../../sdk/node/agent-os.js', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'starter-recovery-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  /^(SystemRoot|WINDIR|TEMP|TMP|TMPDIR|PATH)$/i.test(name)));
const run = args => spawnSync(process.execPath, args, {
  cwd: dir, encoding: 'utf8', env, timeout: 20000, windowsHide: true,
});
const plan = { owner: 'Avery', runtimeId: 'cedar', reviewReady: true };
const receipt = {
  runtimeId: plan.runtimeId, owner: plan.owner, id: 'cedar-start-1', at: '2026-12-15T10:00:00Z', state: 'running',
};

try {
  // The worker records intent, performs a single local action and exits
  // before acknowledging it. Repeating the action would append a second line.
  const interrupted = run(['-e', `
    const fs = require('node:fs');
    fs.writeFileSync('pending.json', process.argv[1], { flag: 'wx' });
    fs.appendFileSync('provider.log', process.argv[2] + '\\n');
    process.exit(23);
  `, JSON.stringify(plan), JSON.stringify(receipt)]);
  assert.equal(interrupted.status, 23, interrupted.stderr);
  const pending = JSON.parse(readFileSync(join(dir, 'pending.json'), 'utf8'));
  const effects = () => readFileSync(join(dir, 'provider.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

  function reconcile(records) {
    if (records.length !== 1) return false;
    const record = records[0];
    if (record.id !== receipt.id || record.runtimeId !== pending.runtimeId
      || record.owner !== pending.owner || record.state !== 'running') return false;
    writeFileSync(join(dir, 'snapshot.json'), JSON.stringify({ ...pending, receipts: records }));
    const summary = run([cli, 'explain-run', '--file', 'snapshot.json']);
    if (summary.status !== 0) return false;
    const view = JSON.parse(summary.stdout);
    return view.ok && view.live_verified === false && view.result.incomplete === false
      && view.result.receipt?.id === receipt.id && view.result.state === 'running';
  }

  function resume(records) {
    if (!reconcile(records)) return 'unknown';
    // Continue with the next step only. No dispatch or retry is reachable here.
    writeFileSync(join(dir, 'summary.txt'), 'Observed one local start.', { flag: 'wx' });
    return 'complete';
  }

  assert.equal(resume([]), 'unknown');
  assert.equal(resume([receipt, receipt]), 'unknown');
  assert.equal(resume([{ ...receipt, id: 'different-start' }]), 'unknown');
  assert.equal(resume([{ ...receipt, owner: 'different-owner' }]), 'unknown');
  assert.equal(resume([{ ...receipt, at: 'invalid' }]), 'unknown');
  assert.equal(resume(effects()), 'complete');
  assert.deepEqual(effects(), [receipt]);
  console.log('PASS interrupted after one synthetic action, reconciled the saved observation and resumed without replay');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
