import test from 'node:test';
import * as api from '../dist/runtime/index.mjs';
import { managedRuntimeCases } from './managed-runtime-fixture.mjs';

for (const [name, check] of Object.entries(managedRuntimeCases)) {
  test(name, { timeout: 15_000 }, () => check(api));
}
