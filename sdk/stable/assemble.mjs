import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));

// Use the same pinned inputs for the release check and offline source matrix.
export function assembleStable(work, dir) {
  assert.ok(dir === 'node' || dir === 'agent-os-cli');
  const pkg = read(join(root, dir, 'package.json'));
  // Reuse byte-identical public sources. Never inherit a change to the
  // development line without reviewing and updating its digest here.
  const source = join(work, dir);
  mkdirSync(source);
  const shared = read(join(root, 'shared-files.json'))[dir];
  const expected = ['package.json', ...pkg.files].sort();
  for (const file of Object.keys(shared)) assert.ok(expected.includes(file));
  for (const file of expected) {
    assert.match(file, /^(?:schema\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
    const pinned = Object.hasOwn(shared, file);
    const input = join(root, pinned ? '..' : '.', dir, file);
    const text = readFileSync(input, 'utf8').replace(/\r\n/g, '\n');
    if (pinned) {
      assert.equal(createHash('sha256').update(text).digest('hex'), shared[file],
        'shared source changed: ' + dir + '/' + file);
    }
    mkdirSync(dirname(join(source, file)), { recursive: true });
    writeFileSync(join(source, file), text, { flag: 'wx' });
  }
  return { source, expected };
}
