import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

// Resolve the transitive matcher used by the installed SDK's glob dependency,
// not a separate test-only minimatch install.
const require = createRequire(import.meta.url);
const sdkRequire = createRequire(require.resolve('e2b'));
const globRequire = createRequire(sdkRequire.resolve('glob'));
const { minimatch } = globRequire('minimatch');

test('SDK glob closure uses the reviewed patched minimatch', () => {
  assert.equal(sdkRequire('glob/package.json').version, '15.0.21');
  assert.equal(globRequire('minimatch/package.json').version, '11.0.33');
});

test('matcher cache preserves default case sensitivity after own proto options', () => {
  const options = JSON.parse('{"__proto__":{"nocase":true}}');
  const pattern = 'risk-fork-cache-isolation.txt';
  const file = pattern.toUpperCase();
  assert.equal(minimatch('UNTOUCHED.TXT', 'untouched.txt'), false);
  minimatch(file, pattern, options);
  // The default caller must not reuse case-insensitive state from another call.
  assert.equal(minimatch(file, pattern), false);
  assert.equal(minimatch(file, pattern, { nocase: true }), true);
  assert.equal(minimatch(file, pattern), false);
  assert.equal(Object.hasOwn(Object.prototype, 'nocase'), false);
});
