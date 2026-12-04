import assert from 'node:assert/strict';
import test from 'node:test';

import * as hosted from '../dist/runtime/index.mjs';

test('private hosted bundle exposes only the worker source hash getter', () => {
  assert.equal(typeof hosted.getE2BRuntimeSdkWorkerSourceHash, 'function');
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(process.versions.node);
  const major = match ? Number(match[1]) : -1;
  const minor = match ? Number(match[2]) : -1;
  const supported = major > 22 || (major === 22 && minor >= 19);
  if (supported) {
    const expected = hosted.getE2BRuntimeSdkWorkerSourceHash();
    assert.match(expected, /^sha256:[a-f0-9]{64}$/);
    assert.equal(hosted.getE2BRuntimeSdkWorkerSourceHash(), expected);
  } else {
    assert.throws(() => hosted.getE2BRuntimeSdkWorkerSourceHash(),
      { code: 'E2B_NODE_RUNTIME_UNSUPPORTED' });
  }

  for (const name of [
    'createE2BRuntimeSdkProcessBoundary',
    'isE2BRuntimeSdkProcessBoundary',
    'isE2BRuntimeSdkProcessPreEntryFailure',
    'isE2BRuntimeSdkProcessSandboxClass',
    'SandboxNotFoundError',
    'FileNotFoundError',
  ]) {
    assert.equal(Object.hasOwn(hosted, name), false, `raw process capability leaked: ${name}`);
  }
});
