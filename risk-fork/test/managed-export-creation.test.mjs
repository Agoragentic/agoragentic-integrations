import assert from 'node:assert/strict';
import nodeTest from 'node:test';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createImmutableWorkspaceExport, destroyImmutableWorkspaceExport } from '../src/adapters/e2b-workspace-export.mjs';
import { inspectRuntimeWorkspace } from '../e2b-template/lib/runtime-contract.mjs';

const test = process.platform === 'win32' ? nodeTest.skip : nodeTest;
async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rf-export-creation-')));
  async function writable(p) {
    const stat = await lstat(p);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      await chmod(p, 0o700);
      for (const entry of await readdir(p)) await writable(path.join(p, entry));
    }
  }
  t.after(async () => { await writable(root); await rm(root, { recursive: true }); });
  const source = path.join(root, 'source'); const exports = path.join(root, 'exports');
  await mkdir(source); await mkdir(exports); await mkdir(path.join(source, 'nested'));
  await writeFile(path.join(source, 'input.txt'), 'bounded source\n');
  await writeFile(path.join(source, 'nested', 'next.txt'), 'nested bounded source\n');
  const inspected = await inspectRuntimeWorkspace(source);
  const input = { source_workspace: source, export_root: exports, export_id: 'e2b_export_creation_fixture',
    expected_workspace_digest: inspected.workspace_digest };
  return { root, exports, input, target: path.join(exports, input.export_id) };
}

test('managed export creation fences nested directory, exclusive write, sync and chmod; fresh cleanup remains possible', async (t) => {
  const f = await fixture(t); const calls = []; let currentChecks = 0;
  const value = await createImmutableWorkspaceExport({ ...f.input, beforeMutation: async (operation, target) => {
    calls.push({ operation, target }); return () => { currentChecks += 1; };
  } });
  assert.equal(value.files.length, 2);
  assert.equal(await readFile(path.join(f.target, 'payload', 'nested', 'next.txt'), 'utf8'), 'nested bounded source\n');
  assert.ok(calls.filter((c) => c.operation === 'e2b.export.mkdir').length >= 4);
  assert.ok(calls.filter((c) => c.operation === 'e2b.export.write').length >= 9,
    'each payload and manifest open/write/sync needs fresh authorization');
  assert.ok(calls.some((c) => c.operation === 'e2b.export.chmod'));
  assert.ok(currentChecks > calls.length, 'post-await/current checks are not just an async callback entry');
  const cleanup = [];
  await destroyImmutableWorkspaceExport({ export_root: f.exports, export_id: f.input.export_id,
    beforeEffect: async (operation) => { cleanup.push(operation); return () => {}; } });
  assert.ok(cleanup.includes('e2b.export.remove'));
  await assert.rejects(lstat(f.target), { code: 'ENOENT' });
});

for (const denied of ['e2b.export.write', 'e2b.export.chmod']) {
  test(`managed export denial at ${denied} retains the partial obligation and never rolls back under creation authority`, async (t) => {
    const f = await fixture(t); let reached = 0;
    await assert.rejects(createImmutableWorkspaceExport({ ...f.input,
      beforeMutation: async (operation) => {
        if (operation === denied && ++reached === 1) throw new Error('synthetic current authority denied');
        return () => {};
      } }), /synthetic current authority denied/);
    assert.equal(reached, 1);
    assert.equal((await lstat(f.target)).isDirectory(), true, 'no stale cleanup in exporter catch');
  });
}

test('managed export rejects root replacement during awaited authorization without touching replacement', async (t) => {
  const f = await fixture(t); let replaced = false;
  await assert.rejects(createImmutableWorkspaceExport({ ...f.input,
    beforeMutation: async (_operation, target) => {
      if (!replaced && target === f.target) {
        replaced = true;
        await rename(f.exports, f.exports + '-original');
        await mkdir(f.exports); await writeFile(path.join(f.exports, 'sentinel'), 'preserve');
      }
      return () => {};
    } }), /changed|replaced/);
  assert.equal(replaced, true);
  assert.deepEqual(await readdir(f.exports), ['sentinel']);
  assert.equal(await readFile(path.join(f.exports, 'sentinel'), 'utf8'), 'preserve');
});

test('managed export honors a synchronous post-fence denial before mutation', async (t) => {
  const f = await fixture(t); let denied = 0;
  await assert.rejects(createImmutableWorkspaceExport({ ...f.input,
    beforeMutation: async (_operation, target) => () => {
      if (target === f.target) { denied += 1; throw new Error('retired after await'); }
    } }), /retired after await/);
  assert.equal(denied, 1);
  assert.deepEqual(await readdir(f.exports), []);
});
