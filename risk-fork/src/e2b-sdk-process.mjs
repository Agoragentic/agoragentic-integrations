import { assertE2BNodeRuntime } from './e2b-node-runtime.mjs';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { types as utilTypes } from 'node:util';
import { canonicalize, sha256Ref } from './canonical.mjs';
import {
  assertAllowedKeys, assertPlainObject, boundedInteger, requireSha256Ref, requireString,
} from './util.mjs';
import {
  assertManagedEffectAuthorityCurrent, assertManagedEffectAuthorityScope, authorizeManagedEffect, isManagedEffectAuthority,
} from './adapters/e2b-managed-effect-authority.mjs';

const BOUNDARIES = new WeakSet();
const FRAME_BYTES = 2 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const MAX_PROCESSES = 8;
const MAX_PROVIDER_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
const EFFECTFUL_OPERATIONS = new Set(['create', 'kill', 'write_commit', 'file_remove', 'child_kill', 'set_timeout', 'command_run', 'read_next', 'managed_kill', 'managed_effect_permit']);
const PROCESS_SANDBOX_CLASS_SCOPES = new WeakMap();
const PROCESS_PRE_ENTRY_FAILURES = new WeakMap();
let retainedProcesses = 0;

export function isE2BRuntimeSdkProcessSandboxClass(value) {
  return typeof value === 'function' && PROCESS_SANDBOX_CLASS_SCOPES.has(value);
}

export function getE2BRuntimeSdkProcessSandboxIntegrityHash(value) {
  const scope = typeof value === 'function' ? PROCESS_SANDBOX_CLASS_SCOPES.get(value) : null;
  if (!scope) throw new TypeError('SDK integrity requires the original process Sandbox class');
  return scope.sdkIntegrityHash;
}

export function isE2BRuntimeSdkProcessPreEntryFailure(error, SandboxClass) {
  const scope = PROCESS_SANDBOX_CLASS_SCOPES.get(SandboxClass);
  const association = error && typeof error === 'object'
    ? PROCESS_PRE_ENTRY_FAILURES.get(error) : null;
  return Boolean(scope && association?.scope === scope && association.operation === 'create');
}

function failure(code = 'E2B_SDK_PROCESS_OUTCOME_UNKNOWN') {
  const error = new Error('E2B SDK process boundary failed; provider outcome is not established');
  error.name = 'E2BSdkProcessBoundaryError';
  error.code = code;
  error.retryable = false;
  error.production_qualified = false;
  error.provider_outcome = 'unknown';
  return error;
}

// Shared with the serialized worker. This is a closed, detached restriction,
// not proof of a persisted one-use intent or authority to start recovery.
function snapshotCleanupScope(value) {
  const object = (input, keys) => {
    if (!input || ![null, Object.prototype].includes(Object.getPrototypeOf(input))) throw new TypeError('cleanup scope object');
    const own = Reflect.ownKeys(input);
    if (own.length !== keys.length || own.some((key) => !keys.includes(key))) throw new TypeError('cleanup scope keys');
    for (const key of own) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new TypeError('cleanup scope descriptor');
    }
  };
  const hash = (input) => {
    if (typeof input !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(input)) throw new TypeError('cleanup scope hash');
    return input;
  };
  const id = (input) => {
    if (typeof input !== 'string' || !input.length || input.length > 500 || /[\0\r\n]/.test(input)) throw new TypeError('cleanup scope ID');
    return input;
  };
  const ids = (input) => {
    if (!Array.isArray(input) || input.length > 1_000
      || Reflect.ownKeys(input).length !== input.length + 1) throw new TypeError('cleanup scope IDs');
    const output = [];
    for (let index = 0; index < input.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new TypeError('cleanup scope ID descriptor');
      output.push(id(descriptor.value));
    }
    if (new Set(output).size !== output.length) throw new TypeError('duplicate cleanup ID');
    return Object.freeze(output);
  };
  object(value, ['attempt_intent_hash', 'run_ref_hash', 'template_id', 'metadata',
    'sdk_integrity_hash', 'known_sandbox_ids', 'kill_attempted_ids']);
  object(value.metadata, ['agoragentic.risk_fork.profile', 'agoragentic.risk_fork.run_hash']);
  const run = hash(value.run_ref_hash);
  if (value.metadata['agoragentic.risk_fork.profile'] !== 'agoragentic.risk-fork.e2b-live-qualification.v1'
    || value.metadata['agoragentic.risk_fork.run_hash'] !== run) throw new TypeError('cleanup metadata binding');
  const known = ids(value.known_sandbox_ids);
  const attempted = ids(value.kill_attempted_ids);
  if (attempted.some((entry) => !known.includes(entry))) throw new TypeError('cleanup attempted ID is unknown');
  return Object.freeze({ attempt_intent_hash: hash(value.attempt_intent_hash),
    run_ref_hash: run, template_id: id(value.template_id), metadata: Object.freeze({
      'agoragentic.risk_fork.profile': value.metadata['agoragentic.risk_fork.profile'],
      'agoragentic.risk_fork.run_hash': run,
    }), sdk_integrity_hash: hash(value.sdk_integrity_hash),
    known_sandbox_ids: known, kill_attempted_ids: attempted });
}

function snapshotManagedCleanupScope(value, isProxy = () => false) {
  const object = (input, keys) => {
    if (!input || isProxy(input) || ![null, Object.prototype].includes(Object.getPrototypeOf(input))) throw new TypeError('managed cleanup scope object');
    const own = Reflect.ownKeys(input);
    if (own.length !== keys.length || own.some((key) => !keys.includes(key))) throw new TypeError('managed cleanup scope keys');
    for (const key of own) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new TypeError('managed cleanup scope descriptor');
    }
  };
  const id = (input, field) => {
    if (typeof input !== 'string' || !input.length || input.length > 1_024 || /[\0\r\n]/.test(input)) throw new TypeError(field);
    return input;
  };
  const hash = (input) => {
    if (typeof input !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(input)) throw new TypeError('managed cleanup hash');
    return input;
  };
  object(value, ['schema', 'resource_ref', 'template_id', 'metadata', 'sdk_integrity_hash', 'known_sandbox_ids']);
  if (value.schema !== 'agoragentic.risk-fork.e2b-managed-cleanup-scope.v1') throw new TypeError('managed cleanup scope schema');
  const metadataKeys = [
    'agoragentic.risk_fork.schema', 'agoragentic.risk_fork.profile',
    'agoragentic.risk_fork.cleanup_ref', 'agoragentic.risk_fork.capsule_hash',
    'agoragentic.risk_fork.workspace_manifest_hash', 'agoragentic.risk_fork.identity_hash',
    'agoragentic.risk_fork.network_policy_hash', 'agoragentic.risk_fork.template_hash',
    'agoragentic.risk_fork.bootstrap_artifact_hash', 'agoragentic.risk_fork.runner_artifact_hash',
    'agoragentic.risk_fork.tenant_id_hash', 'agoragentic.risk_fork.invocation_ref_hash',
    'agoragentic.risk_fork.provider_binding_hash', 'agoragentic.risk_fork.provider_recovery_key',
  ];
  object(value.metadata, metadataKeys);
  const descriptors = Object.getOwnPropertyDescriptors(value.metadata);
  const metadata = Object.create(null);
  for (const key of metadataKeys) {
    const descriptor = descriptors[key];
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new TypeError('managed cleanup metadata descriptor');
    metadata[key] = id(descriptor.value, 'managed cleanup metadata value');
  }
  if (metadata['agoragentic.risk_fork.profile'] !== 'agoragentic.risk-fork.e2b-clean-template.managed.v2'
    || metadata['agoragentic.risk_fork.schema'] !== 'v2') throw new TypeError('managed cleanup metadata profile');
  if (!Array.isArray(value.known_sandbox_ids) || isProxy(value.known_sandbox_ids)
    || value.known_sandbox_ids.length > 1_000
    || Reflect.ownKeys(value.known_sandbox_ids).length !== value.known_sandbox_ids.length + 1) {
    throw new TypeError('managed cleanup sandbox IDs');
  }
  const known = [];
  for (let index = 0; index < value.known_sandbox_ids.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value.known_sandbox_ids, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new TypeError('managed cleanup sandbox ID descriptor');
    known.push(id(descriptor.value, 'managed cleanup sandbox ID'));
  }
  if (new Set(known).size !== known.length) throw new TypeError('duplicate managed cleanup sandbox ID');
  return Object.freeze({
    schema: value.schema,
    resource_ref: id(value.resource_ref, 'managed cleanup resource reference'),
    template_id: id(value.template_id, 'managed cleanup template ID'),
    metadata: Object.freeze(metadata),
    sdk_integrity_hash: hash(value.sdk_integrity_hash),
    known_sandbox_ids: Object.freeze(known),
  });
}

// Creation/execution is a separate restriction from historical cleanup. The
// host capability and stable credential binding remain exclusively in parent.
function snapshotManagedEffectScope(value, cleanupSnapshot, isProxy = () => false) {
  const keys = ['schema', 'method', 'resource_ref', 'template_id', 'metadata', 'sdk_integrity_hash', 'known_sandbox_ids'];
  if (!value || isProxy(value) || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new TypeError('managed effect scope object');
  }
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || own.some((key) => !keys.includes(key))) throw new TypeError('managed effect scope keys');
  for (const key of own) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d.enumerable || !Object.hasOwn(d, 'value')) throw new TypeError('managed effect scope descriptor');
  }
  if (value.schema !== 'agoragentic.risk-fork.e2b-managed-effect-scope.v1'
    || !['createFork', 'executeInFork'].includes(value.method)) throw new TypeError('managed effect scope method');
  const checked = cleanupSnapshot({ schema: 'agoragentic.risk-fork.e2b-managed-cleanup-scope.v1',
    resource_ref: value.resource_ref, template_id: value.template_id, metadata: value.metadata,
    sdk_integrity_hash: value.sdk_integrity_hash, known_sandbox_ids: value.known_sandbox_ids }, isProxy);
  if (checked.known_sandbox_ids.length > 1
    || value.method === 'executeInFork' && checked.known_sandbox_ids.length !== 1) {
    throw new TypeError('managed effect scope must identify exactly the created child');
  }
  return Object.freeze({ schema: value.schema, method: value.method,
    resource_ref: checked.resource_ref, template_id: checked.template_id,
    metadata: checked.metadata, sdk_integrity_hash: checked.sdk_integrity_hash,
    known_sandbox_ids: checked.known_sandbox_ids });
}

// Serialized into a fresh Node process as well as run by its clean parent.
// Keep this function self-contained: no ambient imports, closures or test seams.
async function checkReadonlyCustody(config, runtimeFiles = []) {
  const fs = await import('node:fs/promises');
  const { constants } = await import('node:fs');
  const crypto = await import('node:crypto');
  const posix = (await import('node:path')).posix;
  if (process.platform !== 'linux' || typeof process.getuid !== 'function'
    || process.getuid() === 0 || process.getgid() === 0) throw new Error('unsupported custody');
  const status = await fs.readFile('/proc/self/status', 'utf8');
  for (const key of ['CapEff', 'CapPrm', 'CapAmb']) {
    if (!new RegExp(`^${key}:\\s+0+$`, 'm').test(status)) throw new Error('capability custody');
  }
  if (!/^NoNewPrivs:\s+1$/m.test(status) || process.getgroups().includes(0)) {
    throw new Error('privilege custody');
  }
  const mounts = (await fs.readFile('/proc/self/mountinfo', 'utf8')).trim().split('\n').map((line) => {
    const fields = line.split(' ');
    if (fields.length < 10 || !fields.includes('-')) throw new Error('mount observation');
    const mount = fields[4].replace(/\\([0-7]{3})/g, (_, value) => String.fromCharCode(parseInt(value, 8)));
    return { mount, readonly: fields[5].split(',').includes('ro') };
  });
  for (const entry of [config.runtimeArtifactPath, config.packageDirectory, config.nodePath, ...runtimeFiles]) {
    if (!posix.isAbsolute(entry) || await fs.realpath(entry) !== entry) throw new Error('canonical custody');
    const applicable = mounts.filter(({ mount }) => entry === mount || entry.startsWith(mount === '/' ? '/' : `${mount}/`))
      .sort((left, right) => right.mount.length - left.mount.length);
    if (!applicable[0]?.readonly) throw new Error('writable custody');
  }
  const hash = async (file, expected) => {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size > 512 * 1024 * 1024) throw new Error('artifact custody');
      const digest = crypto.createHash('sha256');
      const buffer = Buffer.alloc(256 * 1024);
      let total = 0;
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        total += bytesRead;
        if (total > before.size) throw new Error('artifact drift');
        digest.update(buffer.subarray(0, bytesRead));
      }
      const after = await handle.stat();
      const named = await fs.lstat(file);
      if (total !== before.size || before.dev !== after.dev || before.ino !== after.ino
        || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
        || named.isSymbolicLink() || named.dev !== after.dev || named.ino !== after.ino
        || `sha256:${digest.digest('hex')}` !== expected) throw new Error('artifact pin');
    } finally { await handle.close(); }
  };
  await hash(config.runtimeArtifactPath, config.runtimeArtifactHash);
  await hash(config.nodePath, config.nodeArtifactHash);
  if (process.execPath !== config.nodePath) throw new Error('runtime identity');
  return { uid: process.getuid(), gid: process.getgid(), readonly: true };
}

// Internal composition helper; checking a mount is not creating one. The
// actual installation and fresh launch must have these host-owned properties.
export async function assertE2BRuntimeSdkReadonlyCustody(profile, runtimeFiles) {
  return checkReadonlyCustody(profile, runtimeFiles);
}

// Only trusted SDK objects live in this process. The protocol never accepts
// property paths, arbitrary callbacks, eval text or an alternate SDK loader.
async function sdkProcessMain(checkCustody, assertRuntime, cleanupSnapshot, managedCleanupSnapshot, managedEffectSnapshot) {
  assertRuntime();
  const crypto = await import('node:crypto');
  const { pathToFileURL } = await import('node:url');
  const MAX_PROVIDER_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
  const LIMIT = 2 * 1024 * 1024;
  const CHUNK = 64 * 1024;
  const WRITE_LIMIT = 32 * 1024 * 1024;
  const READ_LIMIT = 4 * 1024 * 1024;
  const frame = Buffer.alloc(LIMIT);
  let used = 0;
  let initialized = false;
  let verifier;
  let binding;
  let sdk;
  let Sandbox;
  let cleanupScope;
  let cleanupExpires = 0;
  let cleanupRequests = 0;
  const cleanupKnown = new Set();
  const cleanupAttempted = new Set();
  const managedPermits = new Map();
  let managedPreflightSequence = 0;
  let inflight = 0;
  let creating = 0;
  let openingReads = 0;
  let sequence = 0;
  let writeBytes = 0;
  const children = new Map();
  const lists = new Map();
  const writes = new Map();
  const reads = new Map();
  const mutations = new WeakSet();
  const retiring = new WeakSet();
  class ReadRetired extends Error {}
  const send = (value) => {
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
    if (bytes.length > LIMIT) throw new Error('output bound');
    process.stdout.write(bytes);
  };
  const closed = (value, keys) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((key) => !keys.includes(key))) throw new Error('closed wire');
  };
  const string = (value, max = 500) => {
    if (typeof value !== 'string' || !value.length || value.length > max || /[\0\r\n]/.test(value)) throw new Error('string bound');
    return value;
  };
  const integer = (value, max, min = 0) => {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('integer bound');
    return value;
  };
  const requestOptions = (args) => ({ requestTimeoutMs: integer(args.requestTimeoutMs, 600_000, 1) });
  const plain = (value, depth = 0, count = { value: 0 }) => {
    if (++count.value > 8_192 || depth > 20) throw new Error('data bound');
    if (value instanceof Date) return value.toISOString();
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
      if (typeof value === 'string' && Buffer.byteLength(value) > 128 * 1024) throw new Error('text bound');
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (Array.isArray(value)) {
      if (value.length > 1_000) throw new Error('array bound');
      return value.map((entry) => plain(entry, depth + 1, count));
    }
    if (!value || typeof value !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw new Error('data shape');
    const output = Object.create(null);
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value') || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('data descriptor');
      output[key] = plain(descriptor.value, depth + 1, count);
    }
    return output;
  };
  const info = (value) => {
    const result = Object.create(null);
    for (const key of ['sandboxId', 'sandboxID', 'templateId', 'templateID', 'metadata', 'state',
      'allowInternetAccess', 'network', 'lifecycle', 'volumeMounts', 'startedAt', 'endAt']) {
      if (Object.hasOwn(value, key)) result[key] = plain(value[key]);
    }
    string(result.sandboxId ?? result.sandboxID);
    string(result.templateId ?? result.templateID);
    return result;
  };
  const cleanupTransport = (args) => {
    const remaining = Math.floor(cleanupExpires - performance.now());
    if (remaining <= 0) throw new Error('cleanup budget expired');
    return { requestTimeoutMs: Math.min(requestOptions(args).requestTimeoutMs, remaining) };
  };
  const cleanupInfo = (value, expectedId) => {
    const result = info(value);
    const id = result.sandboxId ?? result.sandboxID;
    if (expectedId != null && id !== expectedId
      || result.sandboxID != null && result.sandboxID !== id
      || (result.templateId ?? result.templateID) !== cleanupScope.template_id
      || result.templateID != null && result.templateID !== cleanupScope.template_id) throw new Error('cleanup identity mismatch');
    closed(result.metadata, Object.keys(cleanupScope.metadata));
    if (Object.keys(result.metadata).length !== 2
      || Object.entries(cleanupScope.metadata).some(([key, value]) => result.metadata[key] !== value)) throw new Error('cleanup metadata mismatch');
    return result;
  };
  const managedInfo = (value, scope, expectedId) => {
    const result = info(value);
    const id = result.sandboxId ?? result.sandboxID;
    if (expectedId != null && id !== expectedId
      || result.sandboxID != null && result.sandboxID !== id
      || (result.templateId ?? result.templateID) !== scope.template_id
      || result.templateID != null && result.templateID !== scope.template_id) throw new Error('managed cleanup identity mismatch');
    closed(result.metadata, Object.keys(scope.metadata));
    if (Object.keys(result.metadata).length !== Object.keys(scope.metadata).length
      || Object.entries(scope.metadata).some(([key, value]) => result.metadata[key] !== value)) throw new Error('managed cleanup metadata mismatch');
    return result;
  };
  const managedPreflight = async (requestId, scope, operation, timeoutMs) => {
    const sequence = ++managedPreflightSequence;
    const nonce = crypto.randomUUID();
    let timer;
    const promise = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        managedPermits.delete(sequence);
        reject(new Error('managed cleanup permit timeout'));
      }, timeoutMs);
      managedPermits.set(sequence, { requestId, nonce, operation, target: scope.resource_ref, resolve, reject, timer });
    });
    send({ type: 'effect_preflight', request_id: requestId, sequence, nonce, operation,
      target: scope.resource_ref,
      scope_hash: `sha256:${crypto.createHash('sha256').update(JSON.stringify(scope)).digest('hex')}` });
    return promise;
  };
  const child = (handle) => {
    const value = children.get(string(handle));
    if (!value) throw new Error('unknown child handle');
    return value;
  };
  const managedChildren = new WeakMap();
  const effectScope = (args, value = null, creation = false) => {
    const retained = value && managedChildren.get(value);
    if (!Object.hasOwn(args, 'managedScope')) {
      if (retained) throw new Error('managed child requires current method authority');
      return null;
    }
    const scope = managedEffectSnapshot(args.managedScope, managedCleanupSnapshot);
    if (!binding || scope.sdk_integrity_hash !== binding.integrity_hash) throw new Error('managed effect SDK binding');
    if (creation) {
      if (scope.method !== 'createFork' || scope.known_sandbox_ids.length !== 0
        || scope.template_id !== args.template || JSON.stringify(scope.metadata) !== JSON.stringify(managedCleanupSnapshot({
          schema: 'agoragentic.risk-fork.e2b-managed-cleanup-scope.v1', resource_ref: scope.resource_ref,
          template_id: args.template, metadata: args.options.metadata, sdk_integrity_hash: scope.sdk_integrity_hash,
          known_sandbox_ids: [],
        }).metadata)) throw new Error('managed creation binding');
    } else {
      if (!value || !retained || scope.known_sandbox_ids[0] !== value.sandboxId
        || scope.known_sandbox_ids.length !== 1 || scope.template_id !== retained.template_id
        || JSON.stringify(scope.metadata) !== JSON.stringify(retained.metadata)
        || scope.resource_ref !== (scope.method === 'createFork' ? retained.resource_ref : `e2b-sandbox:${value.sandboxId}`)) {
        throw new Error('managed child method/resource binding');
      }
    }
    return scope;
  };
  const permitEffect = async (requestId, scope, operation, timeoutMs) => {
    if (!scope) return { requestTimeoutMs: timeoutMs };
    const expires = performance.now() + timeoutMs;
    const allowed = scope.method === 'createFork'
      ? ['e2b.sandbox.create', 'e2b.sandbox.observe', 'e2b.sandbox.set_timeout', 'e2b.sandbox.write', 'e2b.sandbox.read', 'e2b.sandbox.command_run']
      : ['e2b.sandbox.observe', 'e2b.sandbox.set_timeout', 'e2b.sandbox.write', 'e2b.sandbox.read', 'e2b.sandbox.file_remove', 'e2b.sandbox.command_run'];
    if (!allowed.includes(operation)) throw new Error('managed effect method does not permit operation');
    await managedPreflight(requestId, scope, operation, timeoutMs);
    const remaining = Math.floor(expires - performance.now());
    if (remaining < 1) throw new Error('managed effect request deadline expired');
    return { requestTimeoutMs: remaining };
  };
  const base64 = (value) => {
    if (typeof value !== 'string' || value.length > 4 * Math.ceil(CHUNK / 3)) throw new Error('binary bound');
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length > CHUNK || bytes.toString('base64') !== value) throw new Error('binary encoding');
    return bytes;
  };
  const mutate = async (value, enter, action) => {
    if (mutations.has(value) || retiring.has(value)) throw new Error('child mutation already entered or retired');
    mutations.add(value);
    try {
      enter(); const result = await action();
      if (retiring.has(value)) throw new Error('effect completed after retirement began');
      return result;
    }
    finally { mutations.delete(value); }
  };
  const retireChild = (value) => {
    for (const [handle, owned] of children) if (owned === value) children.delete(handle);
    for (const [handle, entry] of writes) if (entry.child === value) {
      writes.delete(handle); writeBytes -= entry.bytes.length;
    }
    for (const [handle, entry] of reads) if (entry.child === value) {
      reads.delete(handle); entry.cancelled = true; entry.controller.abort();
      void entry.reader.cancel().catch(() => {});
    }
  };
  const dispatch = async (operation, args, enter, requestId) => {
    if (cleanupScope) {
      if (!['load', 'get_info', 'kill', 'list_exact'].includes(operation)) throw new Error('cleanup operation forbidden');
      if (++cleanupRequests > 128 || performance.now() >= cleanupExpires) throw new Error('cleanup budget exhausted');
    }
    if (operation === 'load') {
      closed(args, ['expected']);
      if (sdk) {
        if (JSON.stringify(args.expected) !== JSON.stringify(binding)) throw new Error('loaded binding');
      } else {
        const loaded = await verifier.load(args.expected);
        sdk = loaded.module;
        Sandbox = sdk.Sandbox ?? sdk.default?.Sandbox ?? sdk.default;
        if (typeof Sandbox !== 'function' || ['create', 'getInfo', 'list', 'kill'].some((key) => typeof Sandbox[key] !== 'function')) throw new Error('SDK contract');
      }
      return { binding };
    }
    if (!sdk) throw new Error('SDK not loaded');
    if (operation === 'managed_effect_permit') {
      closed(args, ['request_id', 'sequence', 'nonce', 'operation', 'target', 'permit']);
      const pending = managedPermits.get(integer(args.sequence, Number.MAX_SAFE_INTEGER, 1));
      if (!pending || pending.requestId !== args.request_id || pending.nonce !== args.nonce
        || pending.operation !== args.operation || pending.target !== args.target || args.permit !== true) {
        throw new Error('managed cleanup permit mismatch or replay');
      }
      managedPermits.delete(args.sequence);
      clearTimeout(pending.timer);
      enter();
      pending.resolve(true);
      return { accepted: true };
    }
    if (operation === 'managed_get_info' || operation === 'managed_list_exact' || operation === 'managed_kill') {
      closed(args, operation === 'managed_get_info' || operation === 'managed_kill'
        ? ['sandboxId', 'requestTimeoutMs', 'managedScope']
        : ['requestTimeoutMs', 'managedScope']);
      const scope = managedCleanupSnapshot(args.managedScope);
      const transport = requestOptions(args);
      const managedDeadline = performance.now() + transport.requestTimeoutMs;
      const managedTransport = () => {
        const remaining = Math.floor(managedDeadline - performance.now());
        if (remaining <= 0) throw new Error('managed cleanup request deadline expired');
        return { requestTimeoutMs: remaining };
      };
      if (!binding || scope.sdk_integrity_hash !== binding.integrity_hash) throw new Error('managed cleanup SDK binding');
      const perform = async (op) => managedPreflight(requestId, scope, op, managedTransport().requestTimeoutMs);
      if (operation === 'managed_get_info') {
        const sandboxId = string(args.sandboxId);
        if (!scope.known_sandbox_ids.includes(sandboxId)) throw new Error('managed cleanup unknown sandbox');
        await perform('e2b.sandbox.observe');
        enter();
        return managedInfo(await Sandbox.getInfo(sandboxId, managedTransport()), scope, sandboxId);
      }
      if (operation === 'managed_kill') {
        const sandboxId = string(args.sandboxId);
        if (!scope.known_sandbox_ids.includes(sandboxId) || cleanupAttempted.has(sandboxId)) throw new Error('managed cleanup kill is not admitted');
        cleanupAttempted.add(sandboxId);
        await perform('e2b.sandbox.observe');
        enter();
        const observed = managedInfo(await Sandbox.getInfo(sandboxId, managedTransport()), scope, sandboxId);
        await perform('e2b.sandbox.kill');
        enter();
        return { acknowledged: (await Sandbox.kill(sandboxId, managedTransport())) === true, observed };
      }
      await perform('e2b.sandbox.list');
      enter();
      const paginator = Sandbox.list({ query: { state: ['running', 'paused'], metadata: { ...scope.metadata } }, ...managedTransport() });
      if (!paginator || typeof paginator.nextItems !== 'function' || typeof paginator.hasNext !== 'boolean') throw new Error('managed cleanup list contract');
      const found = [];
      let pages = 0;
      let entries = 0;
      try {
        while (paginator.hasNext) {
          if (++pages > 10) throw new Error('managed cleanup listing incomplete');
          await perform('e2b.sandbox.list');
          const items = await paginator.nextItems(managedTransport());
          if (!Array.isArray(items) || (entries += items.length) > 1_000 || typeof paginator.hasNext !== 'boolean') throw new Error('managed cleanup listing incomplete');
          for (const item of items) found.push(managedInfo(item, scope, null));
          if (paginator.hasNext && (pages === 10 || entries === 1_000)) throw new Error('managed cleanup listing incomplete');
        }
      } finally { if (typeof paginator.close === 'function') await paginator.close(); }
      return { items: found };
    }
    if (cleanupScope && operation === 'list_exact') {
      closed(args, ['requestTimeoutMs']);
      enter();
      const paginator = Sandbox.list({ query: { state: ['running', 'paused'], metadata: { ...cleanupScope.metadata } }, ...cleanupTransport(args) });
      if (typeof paginator?.nextItems !== 'function' || typeof paginator.hasNext !== 'boolean') throw new Error('cleanup list contract');
      const found = new Map();
      let pages = 0;
      let entries = 0;
      while (paginator.hasNext) {
        if (++pages > 10) throw new Error('cleanup listing incomplete');
        const items = await paginator.nextItems(cleanupTransport(args));
        if (!Array.isArray(items) || (entries += items.length) > 1_000
          || typeof paginator.hasNext !== 'boolean') throw new Error('cleanup listing incomplete');
        for (const item of items) {
          const checked = cleanupInfo(item);
          const id = checked.sandboxId ?? checked.sandboxID;
          if (found.has(id)) throw new Error('cleanup duplicate observation');
          found.set(id, checked);
        }
        if (paginator.hasNext && (pages === 10 || entries === 1_000)) throw new Error('cleanup listing incomplete');
      }
      cleanupTransport(args);
      if (new Set([...cleanupKnown, ...found.keys()]).size > 1_000) throw new Error('cleanup identity capacity');
      for (const id of found.keys()) cleanupKnown.add(id);
      return { items: [...found.values()] };
    }
    if (operation === 'create') {
      closed(args, ['template', 'options', 'requestTimeoutMs', 'managedScope']);
      string(args.template);
      closed(args.options, ['timeoutMs', 'secure', 'allowInternetAccess', 'network', 'lifecycle', 'metadata', 'envs', 'iam', 'volumeMounts']);
      if (children.size + creating >= 32) throw new Error('child capacity');
      plain(args.options);
      const transport = requestOptions(args);
      const scope = effectScope(args, null, true);
      creating += 1;
      let value;
      try {
        const currentTransport = await permitEffect(requestId, scope, 'e2b.sandbox.create', transport.requestTimeoutMs);
        enter(); value = await Sandbox.create(args.template, { ...args.options, ...currentTransport });
      }
      finally { creating -= 1; }
      const sandboxId = string(value?.sandboxId);
      const handle = crypto.randomUUID();
      children.set(handle, value);
      if (scope) managedChildren.set(value, scope);
      return { handle, sandboxId };
    }
    if (operation === 'get_info' || operation === 'kill') {
      closed(args, ['sandboxId', 'requestTimeoutMs', 'managedScope']);
      string(args.sandboxId);
      if (cleanupScope) {
        if (!cleanupKnown.has(args.sandboxId)) throw new Error('cleanup unknown sandbox');
        if (operation === 'kill') {
          if (cleanupAttempted.has(args.sandboxId)) throw new Error('cleanup kill already attempted');
          // Reserve synchronously: requests may overlap during getInfo below.
          cleanupAttempted.add(args.sandboxId);
        }
        enter();
        const observed = cleanupInfo(await Sandbox.getInfo(args.sandboxId, cleanupTransport(args)), args.sandboxId);
        if (operation === 'get_info') return observed;
        // Recheck the monotonic budget after fresh identity validation and
        // immediately before the only allowed provider mutation. No TTL change.
        const acknowledged = (await Sandbox.kill(args.sandboxId, cleanupTransport(args))) === true;
        return { acknowledged };
      }
      const transport = requestOptions(args);
      const owned = [...children.values()].find((value) => value.sandboxId === args.sandboxId);
      const scope = effectScope(args, owned);
      if (scope && operation !== 'get_info') throw new Error('creation/execution cannot kill');
      const currentTransport = await permitEffect(requestId, scope, 'e2b.sandbox.observe', transport.requestTimeoutMs);
      enter();
      if (operation === 'get_info') return info(await Sandbox.getInfo(args.sandboxId, currentTransport));
      for (const value of children.values()) if (value.sandboxId === args.sandboxId) retiring.add(value);
      const acknowledged = (await Sandbox.kill(args.sandboxId, transport)) === true;
      if (acknowledged) for (const value of children.values()) {
        if (value.sandboxId === args.sandboxId) retireChild(value);
      }
      return { acknowledged };
    }
    if (operation === 'list_open') {
      closed(args, ['options', 'requestTimeoutMs']);
      closed(args.options, ['query']);
      closed(args.options.query, ['state', 'metadata']);
      plain(args.options);
      if (lists.size >= 32) throw new Error('list capacity');
      const paginator = Sandbox.list({ ...args.options, ...requestOptions(args) });
      if (typeof paginator?.nextItems !== 'function' || typeof paginator.hasNext !== 'boolean') throw new Error('list contract');
      const handle = crypto.randomUUID();
      if (paginator.hasNext) lists.set(handle, { paginator, pages: 0, busy: false });
      return { handle, hasNext: paginator.hasNext };
    }
    if (operation === 'list_close') {
      closed(args, ['handle', 'requestTimeoutMs']); requestOptions(args); string(args.handle); lists.delete(args.handle);
      return { completed: true };
    }
    if (operation === 'list_next') {
      closed(args, ['handle', 'requestTimeoutMs']);
      const transport = requestOptions(args);
      const entry = lists.get(string(args.handle));
      if (!entry || entry.busy || ++entry.pages > 100) throw new Error('list state');
      entry.busy = true;
      try {
        enter();
        const items = await entry.paginator.nextItems(transport);
        if (!Array.isArray(items) || items.length > 1_000 || typeof entry.paginator.hasNext !== 'boolean') throw new Error('list bound');
        const hasNext = entry.paginator.hasNext;
        const result = { items: items.map(info), hasNext };
        if (!hasNext) lists.delete(args.handle);
        return result;
      } finally { entry.busy = false; }
    }
    if (operation === 'write_begin') {
      closed(args, ['handle', 'path', 'size', 'hash']);
      child(args.handle);
      string(args.path, 4_096);
      integer(args.size, WRITE_LIMIT);
      if (!/^sha256:[a-f0-9]{64}$/.test(args.hash) || writes.size >= 8 || writeBytes + args.size > WRITE_LIMIT) throw new Error('write capacity');
      const handle = crypto.randomUUID();
      writes.set(handle, { child: child(args.handle), path: args.path, bytes: Buffer.alloc(args.size), hash: args.hash, used: 0 });
      writeBytes += args.size;
      return { handle };
    }
    if (operation === 'write_chunk') {
      closed(args, ['handle', 'offset', 'bytes']);
      const entry = writes.get(string(args.handle));
      const bytes = base64(args.bytes);
      if (!entry || args.offset !== entry.used || bytes.length > entry.bytes.length - entry.used) throw new Error('write state');
      bytes.copy(entry.bytes, entry.used);
      entry.used += bytes.length;
      return { accepted: bytes.length };
    }
    if (operation === 'write_abort') {
      closed(args, ['handle']);
      const entry = writes.get(string(args.handle));
      if (entry) { writes.delete(args.handle); writeBytes -= entry.bytes.length; }
      return { completed: true };
    }
    if (operation === 'write_commit') {
      closed(args, ['handle', 'managedScope', 'requestTimeoutMs']);
      const entry = writes.get(string(args.handle));
      if (!entry || entry.used !== entry.bytes.length || `sha256:${crypto.createHash('sha256').update(entry.bytes).digest('hex')}` !== entry.hash) throw new Error('write integrity');
      const scope = effectScope(args, entry.child);
      const transport = await permitEffect(requestId, scope, 'e2b.sandbox.write', scope ? requestOptions(args).requestTimeoutMs : 1);
      return mutate(entry.child, enter, async () => {
        writes.delete(args.handle);
        try { await entry.child.files.write(entry.path, entry.bytes, scope ? transport : undefined); return { completed: true }; }
        finally { writeBytes -= entry.bytes.length; }
      });
    }
    if (operation === 'file_remove' || operation === 'child_kill' || operation === 'set_timeout' || operation === 'command_run') {
      const keys = { file_remove: ['handle', 'path', 'managedScope', 'requestTimeoutMs'], child_kill: ['handle', 'requestTimeoutMs'], set_timeout: ['handle', 'timeoutMs', 'requestTimeoutMs', 'managedScope'], command_run: ['handle', 'command', 'timeoutMs', 'managedScope', 'requestTimeoutMs'] };
      closed(args, keys[operation]);
      const value = child(args.handle);
      const scope = effectScope(args, value);
      if (operation === 'file_remove') {
        const target = string(args.path, 4_096);
        const transport = await permitEffect(requestId, scope, 'e2b.sandbox.file_remove', scope ? requestOptions(args).requestTimeoutMs : 1);
        return mutate(value, enter, async () => { await value.files.remove(target, scope ? transport : undefined); return { completed: true }; });
      }
      // Emergency kill must not wait behind a hung command. Its acknowledgement
      // retires only this local capability, never attests remote absence.
      if (operation === 'child_kill') {
        const transport = requestOptions(args);
        retiring.add(value);
        enter(); const acknowledged = (await value.kill(transport)) === true;
        if (acknowledged) retireChild(value);
        return { acknowledged };
      }
      integer(args.timeoutMs, MAX_PROVIDER_TIMEOUT_MS, 1);
      if (operation === 'set_timeout') {
        const transport = requestOptions(args);
        const currentTransport = await permitEffect(requestId, scope, 'e2b.sandbox.set_timeout', transport.requestTimeoutMs);
        return mutate(value, enter, async () => { await value.setTimeout(args.timeoutMs, currentTransport); return { completed: true }; });
      }
      const command = string(args.command, 8_192);
      const transport = await permitEffect(requestId, scope, 'e2b.sandbox.command_run', scope ? requestOptions(args).requestTimeoutMs : 1);
      return mutate(value, enter, async () => {
        const result = await value.commands.run(command, { timeoutMs: scope ? Math.min(args.timeoutMs, transport.requestTimeoutMs) : args.timeoutMs,
          ...(scope ? transport : {}) });
        integer(result?.exitCode, 255);
        // An SDK error field must not be erased into a successful exit code.
        if (result.error != null || typeof result.stdout !== 'string' || typeof result.stderr !== 'string'
          || Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > 128 * 1024) throw new Error('command output bound');
        return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      });
    }
    if (operation === 'read_open') {
      closed(args, ['handle', 'path', 'timeoutMs', 'idleTimeoutMs', 'managedScope', 'requestTimeoutMs']);
      if (reads.size + openingReads >= 8) throw new Error('reader capacity');
      integer(args.timeoutMs, MAX_PROVIDER_TIMEOUT_MS, 1);
      integer(args.idleTimeoutMs, MAX_PROVIDER_TIMEOUT_MS, 1);
      const controller = new AbortController();
      const value = child(args.handle); const target = string(args.path, 4_096);
      openingReads += 1;
      let stream;
      try {
        const scope = effectScope(args, value);
        const transport = await permitEffect(requestId, scope, 'e2b.sandbox.read', args.timeoutMs);
        enter(); stream = await value.files.read(target, {
          format: 'stream', ...transport, streamIdleTimeoutMs: Math.min(args.idleTimeoutMs, transport.requestTimeoutMs), signal: controller.signal,
        });
      } finally { openingReads -= 1; }
      if (retiring.has(value)) {
        // A provider read can resolve after an emergency child kill. Cancel
        // the now-unowned stream before it can become a capability in the
        // retired child map; otherwise retireChild() cannot see this late
        // registration and a post-kill read cursor could survive.
        await stream.cancel().catch(() => {});
        throw new ReadRetired();
      }
      const reader = stream.getReader();
      const handle = crypto.randomUUID();
      reads.set(handle, { child: value, reader, controller, pending: null, offset: 0, bytes: 0, busy: false, cancelled: false });
      return { handle };
    }
    if (operation === 'read_next' || operation === 'read_cancel') {
      closed(args, operation === 'read_next' ? ['handle', 'managedScope', 'requestTimeoutMs'] : ['handle']);
      const entry = reads.get(string(args.handle));
      if (!entry) {
        if (operation === 'read_cancel') return { completed: true };
        throw new Error('reader state');
      }
      if (operation === 'read_cancel') {
        reads.delete(args.handle); entry.cancelled = true; entry.controller.abort();
        // Cancellation is allowed while read_next is pending. Failure or a
        // hung cancellation retires the process through the caller deadline.
        await entry.reader.cancel(); return { completed: true };
      }
      if (entry.busy) throw new Error('reader state');
      entry.busy = true;
      try {
        while (!entry.pending || entry.offset === entry.pending.length) {
          const scope = effectScope(args, entry.child);
          await permitEffect(requestId, scope, 'e2b.sandbox.read', scope ? requestOptions(args).requestTimeoutMs : 1);
          enter();
          const next = await entry.reader.read();
          if (entry.cancelled) throw new ReadRetired();
          if (next.done === true) { reads.delete(args.handle); return { done: true, bytes: '' }; }
          if (!(next.value instanceof Uint8Array) || next.value.byteLength > READ_LIMIT - entry.bytes) throw new Error('read bound');
          entry.bytes += next.value.byteLength;
          entry.pending = Buffer.from(next.value); entry.offset = 0;
        }
        const end = Math.min(entry.offset + CHUNK, entry.pending.length);
        const bytes = entry.pending.subarray(entry.offset, end).toString('base64');
        entry.offset = end;
        return { done: false, bytes };
      } catch (error) {
        reads.delete(args.handle); entry.controller.abort();
        // Release of a failed reader is bounded by process retirement, not a
        // fabricated successful provider cleanup.
        void entry.reader.cancel().catch(() => {});
        throw error;
      } finally { entry.busy = false; }
    }
    throw new Error('unsupported operation');
  };
  const accept = async (message) => {
    if (!initialized) {
      initialized = true;
      closed(message, ['config', 'nonce']);
      const config = message.config;
      closed(config, ['runtimeArtifactPath', 'runtimeArtifactHash', 'packageDirectory', 'nodePath', 'nodeArtifactHash', 'workerSourceHash', 'lifetimeMs', 'cleanupScope']);
      let cleanupScopeHash = null;
      if (Object.hasOwn(config, 'cleanupScope')) {
        cleanupScope = cleanupSnapshot(config.cleanupScope);
        cleanupScopeHash = `sha256:${crypto.createHash('sha256').update(JSON.stringify(cleanupScope)).digest('hex')}`;
        cleanupExpires = performance.now() + integer(config.lifetimeMs, 60_000, 1_000);
        for (const id of cleanupScope.known_sandbox_ids) cleanupKnown.add(id);
        for (const id of cleanupScope.kill_attempted_ids) cleanupAttempted.add(id);
      }
      // Observe the actual eval payload, not a separately supplied copy. This
      // is a consistency check inside a trusted process, not host attestation.
      const evalIndex = process.execArgv.indexOf('--eval');
      if (evalIndex !== 2 || process.execArgv.length !== 4
        || process.execArgv[0] !== '--max-old-space-size=256'
        || process.execArgv[1] !== '--input-type=module') throw new Error('worker argv');
      const workerSourceHash = `sha256:${crypto.createHash('sha256').update(process.execArgv[evalIndex + 1], 'utf8').digest('hex')}`;
      if (workerSourceHash !== config.workerSourceHash) throw new Error('worker source pin');
      const custody = await checkCustody(config);
      const runtime = await import(pathToFileURL(config.runtimeArtifactPath).href);
      verifier = runtime.createE2BRuntimeSdkIntegrityVerifier({ packageDirectory: config.packageDirectory,
        readOnlyRuntime: { runtimeArtifactPath: config.runtimeArtifactPath,
          runtimeArtifactHash: config.runtimeArtifactHash, nodeArtifactHash: config.nodeArtifactHash } });
      binding = await verifier.inspect();
      if (cleanupScope && binding.integrity_hash !== cleanupScope.sdk_integrity_hash) throw new Error('cleanup SDK pin');
      setTimeout(() => process.exit(1), integer(config.lifetimeMs, MAX_PROVIDER_TIMEOUT_MS, 1_000));
      send({ id: 0, result: { binding, pid: process.pid, nonce: message.nonce, custody, workerSourceHash, cleanupScopeHash } });
      return;
    }
    closed(message, ['id', 'operation', 'args']);
    if (!verifier || message.id !== ++sequence
      || message.operation !== 'managed_effect_permit' && inflight >= 4) throw new Error('request state');
    string(message.operation, 64);
    const controlPermit = message.operation === 'managed_effect_permit';
    if (!controlPermit) inflight += 1;
    let entered = false;
    try { send({ id: message.id, result: await dispatch(message.operation, message.args, () => { entered = true; }, message.id) }); }
    catch (error) {
      if (message.operation === 'managed_effect_permit') process.exit(1);
      let kind = entered ? 'unknown' : 'not_entered';
      if (error instanceof ReadRetired) kind = 'read_retired';
      if (['get_info', 'managed_get_info', 'managed_kill'].includes(message.operation)
        && typeof sdk?.SandboxNotFoundError === 'function' && error instanceof sdk.SandboxNotFoundError) kind = 'sandbox_not_found';
      if (['read_open', 'file_remove'].includes(message.operation) && typeof sdk?.FileNotFoundError === 'function' && error instanceof sdk.FileNotFoundError) kind = 'file_not_found';
      send({ id: message.id, error: kind });
    } finally { if (!controlPermit) inflight -= 1; }
  };
  process.stdin.on('data', (chunk) => {
    for (const byte of chunk) {
      if (byte === 10) {
        const message = JSON.parse(frame.subarray(0, used).toString('utf8'));
        used = 0;
        void accept(message).catch(() => process.exit(1));
      } else {
        if (used >= LIMIT) process.exit(1);
        frame[used++] = byte;
      }
    }
  });
  process.stdin.on('end', () => process.exit(1));
}

export function isE2BRuntimeSdkProcessBoundary(value) { return BOUNDARIES.has(value); }

function sdkWorkerSource() {
  return `(${sdkProcessMain.toString()})(${checkReadonlyCustody.toString()}, ${assertE2BNodeRuntime.toString()}, ${snapshotCleanupScope.toString()}, ${snapshotManagedCleanupScope.toString()}, ${snapshotManagedEffectScope.toString()}).catch(() => process.exit(1));`;
}

// Private preparation only. A computed hash is not an approval or authority;
// the live route must bind an independently approved pin in its one-use intent.
export function getE2BRuntimeSdkWorkerSourceHash() {
  assertE2BNodeRuntime();
  return `sha256:${createHash('sha256').update(sdkWorkerSource(), 'utf8').digest('hex')}`;
}

/** Host-owned SDK process, NOT a sandbox for untrusted code or activation grant. */
export function createE2BRuntimeSdkProcessBoundary(options = {}) {
  assertE2BNodeRuntime();
  assertPlainObject(options, 'SDK process options');
  assertAllowedKeys(options, ['runtimeArtifactPath', 'runtimeArtifactHash', 'packageDirectory', 'nodeArtifactHash', 'workerSourceHash', 'providerApiKey', 'deadlineMs', 'lifetimeMs', 'cleanupScope'], 'SDK process options');
  const cleanupScope = Object.hasOwn(options, 'cleanupScope') ? snapshotCleanupScope(options.cleanupScope) : null;
  if (cleanupScope && !Object.hasOwn(options, 'workerSourceHash')) throw new TypeError('cleanup requires explicit worker source pin');
  const cleanupScopeHash = cleanupScope ? `sha256:${createHash('sha256').update(JSON.stringify(cleanupScope)).digest('hex')}` : null;
  // Retain these exact bytes for spawn. Check an explicit expected pin before
  // reading any provider-key property; do not regenerate source after approval.
  const source = sdkWorkerSource();
  const workerSourceHash = `sha256:${createHash('sha256').update(source, 'utf8').digest('hex')}`;
  if (Object.hasOwn(options, 'workerSourceHash')
    && requireSha256Ref(options.workerSourceHash, 'workerSourceHash') !== workerSourceHash) {
    throw failure('E2B_SDK_PROCESS_PROFILE_UNVERIFIED');
  }
  const absolute = (value, field) => {
    const result = requireString(value, field);
    if (!path.isAbsolute(result) || result !== path.resolve(result)) throw new TypeError(`${field} must be canonical absolute`);
    return result;
  };
  const config = Object.freeze({
    runtimeArtifactPath: absolute(options.runtimeArtifactPath, 'runtimeArtifactPath'),
    runtimeArtifactHash: requireSha256Ref(options.runtimeArtifactHash, 'runtimeArtifactHash'),
    packageDirectory: absolute(options.packageDirectory, 'packageDirectory'),
    nodePath: process.execPath,
    nodeArtifactHash: requireSha256Ref(options.nodeArtifactHash, 'nodeArtifactHash'),
    workerSourceHash,
    lifetimeMs: boundedInteger(options.lifetimeMs ?? (cleanupScope ? 60_000 : 300_000), 'lifetimeMs', { min: 1_000, max: cleanupScope ? 60_000 : MAX_PROVIDER_TIMEOUT_MS }),
    ...(cleanupScope ? { cleanupScope } : {}),
  });
  const deadlineMs = boundedInteger(options.deadlineMs ?? 30_000, 'deadlineMs', { min: 100, max: 600_000 });
  const env = Object.create(null);
  if (options.providerApiKey != null) env['E2B_API_KEY'] = requireString(options.providerApiKey, 'providerApiKey', {
    maxLength: 8_192, pattern: /^[\x21-\x7e]+$/,
  });
  // Preserve the SDK's instanceof contract without importing it into the
  // parent. Each boundary has its own classes; only authenticated worker
  // tags for the matching operation mint these errors. Names/codes alone
  // never establish absence, and a typed observation is not cleanup proof.
  class SandboxNotFoundError extends Error {
    constructor() {
      super('E2B SDK process boundary reported sandbox absence; cleanup is not established');
      Object.assign(this, failure(), { name: 'SandboxNotFoundError', code: 'SANDBOX_NOT_FOUND' });
    }
  }
  class FileNotFoundError extends Error {
    constructor() {
      super('E2B SDK process boundary reported file absence; cleanup is not established');
      Object.assign(this, failure(), { name: 'FileNotFoundError', code: 'ENOENT' });
    }
  }
  for (const ErrorClass of [SandboxNotFoundError, FileNotFoundError]) {
    Object.freeze(ErrorClass.prototype); Object.freeze(ErrorClass);
  }
  let child;
  let startup;
  let loaded;
  let pin;
  let retired = false;
  let exited = false;
  let sequence = 0;
  let managedChildEventSequence = 0;
  const managedPreflightRequests = new Map();
  const managedChildNonces = new Set();
  let exitPromise;
  const metrics = {
    requests_started: 0, requests_completed: 0, requests_rejected_before_sdk: 0,
    effectful_outcomes_unknown: 0, request_deadlines_exceeded: 0,
    process_starts: 0, process_exits_observed: 0,
  };
  const pending = new Map();
  const terminate = () => {
    retired = true;
    managedPreflightRequests.clear();
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.detach?.();
      if (EFFECTFUL_OPERATIONS.has(entry.operation)) metrics.effectful_outcomes_unknown += 1;
      entry.reject(failure());
    }
    pending.clear();
    if (child && !exited && child.exitCode === null && child.signalCode === null) {
      // Own a fresh Linux process group. This is a best-effort group kill, not
      // proof against setsid descendants; the host must own the full cgroup.
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Not proof of group absence. */ }
      try { child.kill('SIGKILL'); } catch { /* Not proof of process exit. */ }
    }
  };
  const request = (operation, args, timeoutMs = deadlineMs, preEntryScope = null, signal = null, managedEffect = null, managedPermitMarker = null) => {
    if (signal?.aborted) return Promise.reject(failure());
    if (retired || !child || exited
      || pending.size >= (operation === 'managed_effect_permit' ? 8 : 4)) return Promise.reject(failure());
    const id = sequence + 1;
    const bytes = Buffer.from(`${canonicalize({ id, operation, args })}\n`);
    if (bytes.length > FRAME_BYTES) return Promise.reject(failure());
    sequence = id;
    metrics.requests_started += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { metrics.request_deadlines_exceeded += 1; terminate(); reject(failure()); }, timeoutMs);
      const abort = () => { terminate(); };
      const detach = () => signal?.removeEventListener('abort', abort);
      pending.set(id, { resolve, reject, timer, deadlineAt: performance.now() + timeoutMs,
        operation, preEntryScope, detach, managedEffect, managedPermitMarker });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      child.stdin.write(bytes, (error) => { if (error) terminate(); });
    });
  };
  const splitRequestOptions = (value, providerKeys = []) => {
    assertPlainObject(value, 'SDK request options');
    assertAllowedKeys(value, [...providerKeys, 'signal', 'requestTimeoutMs'], 'SDK request options');
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
        throw new TypeError('SDK request options require plain enumerable data');
      }
    }
    const { signal, requestTimeoutMs, ...payload } = value;
    if (signal != null && !(signal instanceof AbortSignal)) throw new TypeError('SDK request signal must be an AbortSignal');
    const timeoutMs = Math.min(deadlineMs, boundedInteger(requestTimeoutMs ?? deadlineMs,
      'SDK request timeout', { min: 1, max: 600_000 }));
    return { signal, timeoutMs, payload };
  };
  const call = (operation, args, transport, scope = null, remainingMs = transport.timeoutMs) =>
    request(operation, { ...args, requestTimeoutMs: transport.timeoutMs }, remainingMs, scope, transport.signal);
  let managedSdkIntegrityHash = null;
  const managedOptionsSnapshot = (options) => {
    if (options == null) return null;
    if (utilTypes.isProxy(options) || Object.getPrototypeOf(options) !== Object.prototype) {
      throw new TypeError('managed effect options must be plain data');
    }
    const keys = Reflect.ownKeys(options);
    if (keys.length !== 3 || keys.some((key) => !['authority', 'binding', 'scope'].includes(key))) {
      throw new TypeError('managed effect options keys');
    }
    for (const key of keys) {
      const d = Object.getOwnPropertyDescriptor(options, key);
      if (!d.enumerable || !Object.hasOwn(d, 'value')) throw new TypeError('managed effect options descriptor');
    }
    const scope = snapshotManagedEffectScope(options.scope, snapshotManagedCleanupScope, utilTypes.isProxy);
    assertManagedEffectAuthorityScope(options.authority, options.binding, scope.method, scope.resource_ref);
    if (!managedSdkIntegrityHash || scope.sdk_integrity_hash !== managedSdkIntegrityHash) throw failure();
    const stable = Object.freeze({ ...options.binding });
    const expected = {
      tenant_id_hash: sha256Ref({ domain: 'risk-fork/e2b-managed-tenant/v1', value: stable.tenant_id }),
      invocation_ref_hash: sha256Ref({ domain: 'risk-fork/e2b-managed-invocation/v1', value: stable.invocation_ref }),
      provider_binding_hash: stable.provider_binding_hash, provider_recovery_key: stable.provider_recovery_key,
    };
    for (const [key, value] of Object.entries(expected)) {
      if (scope.metadata['agoragentic.risk_fork.' + key] !== value) throw new TypeError('managed effect metadata binding');
    }
    return Object.freeze({ authority: options.authority, binding: stable, scope,
      scopeHash: `sha256:${createHash('sha256').update(JSON.stringify(scope)).digest('hex')}` });
  };
  const effectRequest = (operation, args, managed, timeoutMs = deadlineMs, signal = null, preEntryScope = null) => {
    if (!managed) return request(operation, args, timeoutMs, preEntryScope, signal);
    assertManagedEffectAuthorityScope(managed.authority, managed.binding, managed.scope.method, managed.scope.resource_ref);
    return request(operation, { ...args, managedScope: managed.scope, requestTimeoutMs: timeoutMs },
      timeoutMs, preEntryScope, signal, managed);
  };
  const start = async () => {
    if (retired) throw failure();
    if (startup) return startup;
    startup = (async () => {
      try { await checkReadonlyCustody(config); }
      catch { throw failure('E2B_SDK_PROCESS_PROFILE_UNVERIFIED'); }
      if (retired || retainedProcesses >= MAX_PROCESSES) throw failure();
      retainedProcesses += 1;
      try {
        child = spawn(config.nodePath, ['--max-old-space-size=256', '--input-type=module', '--eval', source], {
          cwd: path.dirname(config.runtimeArtifactPath), env, shell: false, detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch { retainedProcesses -= 1; throw failure(); }
      child.once('spawn', () => { metrics.process_starts += 1; });
      const frame = Buffer.alloc(FRAME_BYTES);
      let used = 0;
      let diagnosticBytes = 0;
      exitPromise = new Promise((resolve) => {
        child.once('close', () => {
          exited = true;
          if (Number.isSafeInteger(child.pid)) metrics.process_exits_observed += 1;
          retainedProcesses -= 1; terminate(); resolve();
        });
      });
      child.once('error', terminate);
      child.stdin.on('error', terminate);
      const handleManagedPreflight = async (message) => {
        assertPlainObject(message, 'managed cleanup preflight');
        assertAllowedKeys(message, ['type', 'request_id', 'sequence', 'nonce', 'operation', 'target', 'scope_hash'], 'managed cleanup preflight');
        if (message.type !== 'effect_preflight'
          || !Number.isSafeInteger(message.request_id) || message.request_id < 1
          || !Number.isSafeInteger(message.sequence) || message.sequence < 1
          || message.sequence !== managedChildEventSequence + 1
          || typeof message.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(message.nonce)
          || managedChildNonces.has(message.nonce)
          || managedPreflightRequests.has(message.request_id)) throw failure();
        managedChildEventSequence = message.sequence;
        managedChildNonces.add(message.nonce);
        if (managedChildNonces.size > 128) managedChildNonces.delete(managedChildNonces.values().next().value);
        const entry = pending.get(message.request_id);
        if (!entry?.managedEffect || message.scope_hash !== entry.managedEffect.scopeHash
          || typeof message.operation !== 'string'
          || message.target !== entry.managedEffect.scope.resource_ref) throw failure();
        if (entry.managedEffect.binding) {
          assertManagedEffectAuthorityScope(entry.managedEffect.authority, entry.managedEffect.binding,
            entry.managedEffect.scope.method, entry.managedEffect.scope.resource_ref);
          const expectedOperation = { create: 'e2b.sandbox.create', get_info: 'e2b.sandbox.observe',
            write_commit: 'e2b.sandbox.write', file_remove: 'e2b.sandbox.file_remove',
            set_timeout: 'e2b.sandbox.set_timeout', command_run: 'e2b.sandbox.command_run',
            read_open: 'e2b.sandbox.read', read_next: 'e2b.sandbox.read' }[entry.operation];
          if (!expectedOperation || message.operation !== expectedOperation) throw failure();
        }
        const marker = Object.freeze({
          requestId: message.request_id,
          sequence: message.sequence,
          nonce: message.nonce,
          operation: message.operation,
          target: message.target,
          scopeHash: message.scope_hash,
        });
        managedPreflightRequests.set(message.request_id, marker);
        await authorizeManagedEffect(entry.managedEffect.authority, {
          operation: message.operation, target: message.target,
        });
        if (retired || pending.get(message.request_id) !== entry) throw failure();
        const remaining = Math.floor(entry.deadlineAt - performance.now());
        if (remaining < 1) throw failure();
        assertManagedEffectAuthorityCurrent(entry.managedEffect.authority, {
          operation: message.operation, target: message.target,
        });
        if (entry.managedEffect.binding) {
          assertManagedEffectAuthorityScope(entry.managedEffect.authority, entry.managedEffect.binding,
            entry.managedEffect.scope.method, entry.managedEffect.scope.resource_ref);
        }
        const accepted = await request('managed_effect_permit', {
          request_id: message.request_id,
          sequence: message.sequence,
          nonce: message.nonce,
          operation: message.operation,
          target: message.target,
          permit: true,
        }, remaining, null, null, null, marker);
        if (accepted?.accepted !== true) throw failure();
      };
      child.stdout.on('data', (chunk) => {
        try {
          for (const byte of chunk) {
            if (byte !== 10) { if (used >= FRAME_BYTES) throw failure(); frame[used++] = byte; continue; }
            const value = JSON.parse(frame.subarray(0, used).toString('utf8')); used = 0;
            assertPlainObject(value, 'SDK response');
            if (value.type === 'effect_preflight') {
              void handleManagedPreflight(value).catch(terminate);
              continue;
            }
            assertAllowedKeys(value, ['id', 'result', 'error'], 'SDK response');
            const entry = pending.get(value.id);
            if (!entry || Object.hasOwn(value, 'result') === Object.hasOwn(value, 'error')) throw failure();
            if (entry.operation === 'managed_effect_permit' && Object.hasOwn(value, 'result')) {
              const marker = entry.managedPermitMarker;
              assertPlainObject(value.result, 'managed effect permit response');
              assertAllowedKeys(value.result, ['accepted'], 'managed effect permit response');
              if (value.result.accepted !== true || !marker
                || managedPreflightRequests.get(marker.requestId) !== marker) throw failure();
              // Consume this exact marker synchronously while parsing its
              // correlated ACK, before a coalesced next preflight frame can be
              // handled in this same stdout chunk.
              managedPreflightRequests.delete(marker.requestId);
            }
            pending.delete(value.id); clearTimeout(entry.timer); entry.detach?.();
            if (value.error) {
              if (value.error === 'sandbox_not_found' && ['get_info', 'managed_get_info', 'managed_kill'].includes(entry.operation)) {
                entry.reject(new SandboxNotFoundError());
              } else if (value.error === 'file_not_found' && ['read_open', 'file_remove'].includes(entry.operation)) {
                entry.reject(new FileNotFoundError());
              } else if (value.error === 'not_entered') {
                metrics.requests_rejected_before_sdk += 1;
                const error = failure('E2B_SDK_PROCESS_NOT_ENTERED');
                if (entry.operation === 'create' && entry.preEntryScope) {
                  PROCESS_PRE_ENTRY_FAILURES.set(error, Object.freeze({
                    scope: entry.preEntryScope, operation: entry.operation,
                  }));
                }
                entry.reject(error);
                if (entry.operation === 'managed_effect_permit') terminate();
              }
              else if (value.error === 'read_retired' && entry.operation === 'read_next') entry.reject(failure('E2B_SDK_PROCESS_READ_RETIRED'));
              else {
                if (EFFECTFUL_OPERATIONS.has(entry.operation)) metrics.effectful_outcomes_unknown += 1;
                entry.reject(failure());
                if (EFFECTFUL_OPERATIONS.has(entry.operation) || entry.operation === 'load') terminate();
              }
            } else { if (value.id !== 0) metrics.requests_completed += 1; entry.resolve(value.result); }
          }
        } catch { terminate(); }
      });
      child.stderr.on('data', (chunk) => { diagnosticBytes += chunk.length; if (diagnosticBytes > 32 * 1024) terminate(); });
      const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { terminate(); reject(failure()); }, deadlineMs);
        pending.set(0, { resolve, reject, timer, operation: 'inspect' });
      });
      const nonce = randomUUID();
      child.stdin.write(`${canonicalize({ config, nonce })}\n`);
      const observed = await ready;
      assertPlainObject(observed, 'SDK startup');
      assertAllowedKeys(observed, ['binding', 'pid', 'nonce', 'custody', 'workerSourceHash', 'cleanupScopeHash'], 'SDK startup');
      if (observed.pid !== child.pid || observed.nonce !== nonce || observed.custody?.readonly !== true
        || observed.workerSourceHash !== workerSourceHash
        || observed.cleanupScopeHash !== cleanupScopeHash
        || observed.custody.uid !== process.getuid() || observed.custody.gid !== process.getgid()) throw failure();
      assertPlainObject(observed.binding, 'SDK binding');
      assertAllowedKeys(observed.binding, ['package', 'version', 'integrity_hash'], 'SDK binding');
      if (observed.binding.package !== 'e2b' || observed.binding.version !== '2.64.0') throw failure();
      requireSha256Ref(observed.binding.integrity_hash, 'SDK integrity hash');
      if (cleanupScope && observed.binding.integrity_hash !== cleanupScope.sdk_integrity_hash) throw failure();
      pin = Object.freeze({ ...observed.binding });
      return pin;
    })().catch((error) => { terminate(); throw error; });
    return startup;
  };
  const expect = (value, keys) => { assertPlainObject(value, 'SDK result'); assertAllowedKeys(value, keys, 'SDK result'); return value; };
  const handle = (value) => requireString(value, 'SDK handle', { maxLength: 100, pattern: /^[a-f0-9-]{36}$/ });
  const bytes = (value) => {
    if (typeof value !== 'string' || value.length > 4 * Math.ceil(CHUNK_BYTES / 3)) throw failure();
    const result = Buffer.from(value, 'base64');
    if (result.length > CHUNK_BYTES || result.toString('base64') !== value) throw failure();
    return result;
  };
  const sandboxFacade = (record, initialManaged = null) => {
    expect(record, ['handle', 'sandboxId']);
    const owned = handle(record.handle);
    const sandboxId = requireString(record.sandboxId, 'sandboxId', { maxLength: 500 });
    const defaultOptions = initialManaged ? Object.freeze({ authority: initialManaged.authority,
      binding: initialManaged.binding, scope: { ...initialManaged.scope, known_sandbox_ids: [sandboxId] } }) : null;
    const currentEffect = (options) => managedOptionsSnapshot(options ?? defaultOptions);
    const files = Object.freeze({
      async write(target, content, managedOptions = undefined) {
        requireString(target, 'file path');
        if (typeof content !== 'string' && !(content instanceof Uint8Array)) throw new TypeError('SDK write requires text or bytes');
        const data = Buffer.from(content);
        const managed = currentEffect(managedOptions);
        if (data.length > 32 * 1024 * 1024) throw new TypeError('SDK file write exceeds 32 MiB');
        const begun = expect(await request('write_begin', { handle: owned, path: target, size: data.length, hash: `sha256:${createHash('sha256').update(data).digest('hex')}` }), ['handle']);
        const write = handle(begun.handle);
        try {
        for (let offset = 0; offset < data.length; offset += CHUNK_BYTES) {
          const chunk = data.subarray(offset, offset + CHUNK_BYTES);
          const accepted = expect(await request('write_chunk', { handle: write, offset, bytes: chunk.toString('base64') }), ['accepted']);
          if (accepted.accepted !== chunk.length) { terminate(); throw failure(); }
        }
        const result = expect(await effectRequest('write_commit', { handle: write }, managed), ['completed']);
        if (result.completed !== true) { terminate(); throw failure(); }
        } finally {
          // The worker releases a committed buffer only after the actual SDK
          // call settles; this cancels only an uncommitted private transfer.
          if (!retired) await request('write_abort', { handle: write }).catch(() => { terminate(); });
        }
      },
      async remove(target, managedOptions = undefined) {
        requireString(target, 'file path');
        await effectRequest('file_remove', { handle: owned, path: target }, currentEffect(managedOptions));
      },
      async read(target, readOptions = {}, managedOptions = undefined) {
        requireString(target, 'file path');
        assertPlainObject(readOptions, 'SDK read options');
        assertAllowedKeys(readOptions, ['format', 'requestTimeoutMs', 'streamIdleTimeoutMs', 'signal'], 'SDK read options');
        if (readOptions.format !== 'stream') throw new TypeError('SDK process files.read requires stream format');
        const total = boundedInteger(readOptions.requestTimeoutMs ?? deadlineMs, 'read deadline', { min: 1, max: 600_000 });
        const idle = boundedInteger(readOptions.streamIdleTimeoutMs ?? total, 'read idle deadline', { min: 1, max: total });
        if (readOptions.signal != null && !(readOptions.signal instanceof AbortSignal)) throw new TypeError('SDK read signal must be an AbortSignal');
        if (readOptions.signal?.aborted) throw failure();
        const managed = currentEffect(managedOptions);
        const opened = expect(await effectRequest('read_open', { handle: owned, path: target, timeoutMs: total, idleTimeoutMs: idle }, managed, total, readOptions.signal), ['handle']);
        const reader = handle(opened.handle);
        let ended = false;
        let received = 0;
        let controller;
        const detach = () => readOptions.signal?.removeEventListener('abort', abort);
        const abort = () => { if (!ended) { ended = true; detach(); controller.error(failure()); void request('read_cancel', { handle: reader }).catch(() => {}); } };
        return new ReadableStream({
          start(value) { controller = value; readOptions.signal?.addEventListener('abort', abort, { once: true }); if (readOptions.signal?.aborted) abort(); },
          async pull(value) {
            if (ended) return;
            try {
              const next = expect(await effectRequest('read_next', { handle: reader }, managed, idle), ['done', 'bytes']);
              if (ended) return;
              if (typeof next.done !== 'boolean') throw failure();
              const data = bytes(next.bytes);
              if (data.length > 4 * 1024 * 1024 - received || next.done && data.length) throw failure();
              received += data.length;
              if (next.done) { ended = true; detach(); value.close(); } else value.enqueue(data);
            } catch (error) { if (!ended) { ended = true; detach(); value.error(error); void request('read_cancel', { handle: reader }).catch(() => { terminate(); }); } }
          },
          async cancel() { if (!ended) { ended = true; detach(); await request('read_cancel', { handle: reader }); } },
        }, { highWaterMark: 0 });
      },
    });
    return Object.freeze({ sandboxId, files,
      commands: Object.freeze({ async run(command, commandOptions = {}, managedOptions = undefined) {
        requireString(command, 'SDK command', { maxLength: 8_192 });
        assertPlainObject(commandOptions, 'SDK command options');
        assertAllowedKeys(commandOptions, ['timeoutMs'], 'SDK command options');
        const timeoutMs = boundedInteger(commandOptions.timeoutMs, 'command timeout', { min: 1, max: 600_000 });
        return expect(await effectRequest('command_run', { handle: owned, command, timeoutMs },
          currentEffect(managedOptions), Math.min(deadlineMs, timeoutMs)), ['exitCode', 'stdout', 'stderr']);
      } }),
      async setTimeout(timeoutMs, options = {}, managedOptions = undefined) {
        boundedInteger(timeoutMs, 'SDK timeout', { min: 1, max: MAX_PROVIDER_TIMEOUT_MS });
        const transport = splitRequestOptions(options);
        await effectRequest('set_timeout', { handle: owned, timeoutMs, requestTimeoutMs: transport.timeoutMs },
          currentEffect(managedOptions), transport.timeoutMs, transport.signal);
      },
      async kill(options = {}) {
        const result = expect(await call('child_kill', { handle: owned }, splitRequestOptions(options)), ['acknowledged']);
        return result.acknowledged === true;
      },
    });
  };
  const boundary = Object.freeze({
    metrics() {
      // Local lifecycle counters only: no identifiers, provider billing,
      // sandbox-absence claims, or new receipt/qualification family.
      return Object.freeze({ ...metrics, sdk_process_retired: retired,
        sdk_process_exit_observed: exited, production_qualified: false,
        provider_cleanup_verified: false });
    },
    async inspect() { return start(); },
    async load(expected) {
      const current = await start();
      if (canonicalize(expected) !== canonicalize(current)) throw failure();
      managedSdkIntegrityHash = current.integrity_hash;
      if (loaded) return loaded;
      loaded = (async () => {
        const observed = expect(await request('load', { expected: current }), ['binding']);
        if (canonicalize(observed.binding) !== canonicalize(current)) throw failure();
        if (cleanupScope) {
          const Sandbox = Object.freeze({
            async getInfo(sandboxId, options = {}) {
              requireString(sandboxId, 'sandboxId', { maxLength: 500 });
              return call('get_info', { sandboxId }, splitRequestOptions(options));
            },
            async kill(sandboxId, options = {}) {
              requireString(sandboxId, 'sandboxId', { maxLength: 500 });
              const result = expect(await call('kill', { sandboxId }, splitRequestOptions(options)), ['acknowledged']);
              return result.acknowledged === true;
            },
            async listExact(options = {}) {
              const result = expect(await call('list_exact', {}, splitRequestOptions(options)), ['items']);
              if (!Array.isArray(result.items) || result.items.length > 1_000) { terminate(); throw failure(); }
              return result.items;
            },
          });
          return Object.freeze({ module: Object.freeze({ Sandbox, SandboxNotFoundError, FileNotFoundError }), ...current });
        }
        const managedCall = async (operation, args, options) => {
          assertPlainObject(options, 'managed cleanup call options');
          assertAllowedKeys(options, ['scope', 'authority', 'requestTimeoutMs', 'signal'], 'managed cleanup call options');
          if (!isManagedEffectAuthority(options.authority)) throw new TypeError('managed cleanup requires a worker-issued effect authority');
          if (options.signal != null && !(options.signal instanceof AbortSignal)) throw new TypeError('managed cleanup signal must be an AbortSignal');
          const scope = snapshotManagedCleanupScope(options.scope, utilTypes.isProxy);
          if (scope.sdk_integrity_hash !== current.integrity_hash) throw failure();
          const timeoutMs = Math.min(deadlineMs, boundedInteger(options.requestTimeoutMs ?? deadlineMs,
            'managed cleanup request timeout', { min: 1, max: 600_000 }));
          const scopeHash = `sha256:${createHash('sha256').update(JSON.stringify(scope)).digest('hex')}`;
          return request(operation, { ...args, managedScope: scope, requestTimeoutMs: timeoutMs }, timeoutMs,
            null, options.signal, { authority: options.authority, scope, scopeHash });
        };
        const managedCleanup = Object.freeze({
          getInfo({ sandboxId, ...options }) {
            requireString(sandboxId, 'managed cleanup sandboxId', { maxLength: 500 });
            return managedCall('managed_get_info', { sandboxId }, options);
          },
          listExact(options) {
            return managedCall('managed_list_exact', {}, options);
          },
          async kill({ sandboxId, ...options }) {
            requireString(sandboxId, 'managed cleanup sandboxId', { maxLength: 500 });
            const result = await managedCall('managed_kill', { sandboxId }, options);
            expect(result, ['acknowledged', 'observed']);
            return result.acknowledged === true;
          },
        });
        class SandboxFacade {
          constructor() { throw new TypeError('SDK process sandbox instances are host-owned'); }
          static async create(template, createOptions, managedOptions = undefined) {
            requireString(template, 'SDK template', { maxLength: 500 });
            const transport = splitRequestOptions(createOptions, ['timeoutMs', 'secure', 'allowInternetAccess', 'network', 'lifecycle', 'metadata', 'envs', 'iam', 'volumeMounts']);
            const managed = managedOptionsSnapshot(managedOptions);
            const record = await effectRequest('create', { template, options: transport.payload, requestTimeoutMs: transport.timeoutMs },
              managed, transport.timeoutMs, transport.signal, PROCESS_SANDBOX_CLASS_SCOPES.get(SandboxFacade));
            return sandboxFacade(record, managed);
          }
          static async getInfo(sandboxId, options = {}, managedOptions = undefined) {
            requireString(sandboxId, 'sandboxId', { maxLength: 500 });
            const transport = splitRequestOptions(options);
            return effectRequest('get_info', { sandboxId, requestTimeoutMs: transport.timeoutMs },
              managedOptionsSnapshot(managedOptions), transport.timeoutMs, transport.signal);
          }
          static async kill(sandboxId, options = {}) {
            requireString(sandboxId, 'sandboxId', { maxLength: 500 });
            const result = expect(await call('kill', { sandboxId }, splitRequestOptions(options)), ['acknowledged']);
            return result.acknowledged === true;
          }
          static list(listOptions) {
            const defaults = splitRequestOptions(listOptions, ['query']);
            const snapshot = JSON.parse(canonicalize(defaults.payload));
            let hasNext = true;
            let cursor;
            let active = false;
            let closed = false;
            return Object.freeze({ get hasNext() { return hasNext; }, async close(options = {}) {
              const transport = splitRequestOptions(options);
              closed = true;
              hasNext = false;
              if (cursor) await call('list_close', { handle: cursor }, transport);
            }, async nextItems(options = {}) {
              const perPage = splitRequestOptions(options);
              const signals = [defaults.signal, perPage.signal].filter(Boolean);
              const transport = { timeoutMs: Math.min(defaults.timeoutMs, perPage.timeoutMs),
                signal: signals.length === 2 ? AbortSignal.any(signals) : signals[0] };
              if (active || !hasNext) throw failure();
              active = true;
              const expires = performance.now() + transport.timeoutMs;
              const remaining = () => {
                const value = Math.ceil(expires - performance.now());
                if (value <= 0) { terminate(); throw failure(); }
                return value;
              };
              try {
                if (!cursor) { const opened = expect(await call('list_open', { options: snapshot }, transport, null, remaining()), ['handle', 'hasNext']); cursor = handle(opened.handle); if (typeof opened.hasNext !== 'boolean') throw failure(); hasNext = opened.hasNext; }
                if (closed) { hasNext = false; await call('list_close', { handle: cursor }, transport, null, remaining()); return []; }
                if (hasNext === false) return [];
                const next = expect(await call('list_next', { handle: cursor }, transport, null, remaining()), ['items', 'hasNext']);
                if (!Array.isArray(next.items) || typeof next.hasNext !== 'boolean') throw failure();
                hasNext = !closed && next.hasNext;
                return next.items;
              } finally { active = false; }
            } });
          }
        }
        PROCESS_SANDBOX_CLASS_SCOPES.set(SandboxFacade, Object.freeze({ sdkIntegrityHash: current.integrity_hash }));
        Object.defineProperty(SandboxFacade, 'managedCleanup', { value: managedCleanup });
        Object.freeze(SandboxFacade.prototype); Object.freeze(SandboxFacade);
        return Object.freeze({ module: Object.freeze({
          Sandbox: SandboxFacade, SandboxNotFoundError, FileNotFoundError,
          managedCleanup,
        }), ...current });
      })().catch((error) => { terminate(); throw error; });
      return loaded;
    },
    async close() {
      terminate();
      if (exitPromise && !exited) {
        let timer;
        await Promise.race([exitPromise, new Promise((resolve) => { timer = setTimeout(resolve, deadlineMs); })]);
        clearTimeout(timer);
      }
      return Object.freeze({ sdk_process_terminated: !child || exited,
        sdk_process_tree_cleanup_verified: false,
        provider_cleanup_verified: false, provider_outcome: 'unknown' });
    },
  });
  BOUNDARIES.add(boundary);
  return boundary;
}
