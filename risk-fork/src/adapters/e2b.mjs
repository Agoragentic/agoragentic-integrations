import { assertE2BNodeRuntime } from '../e2b-node-runtime.mjs';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { types as utilTypes } from 'node:util';

import { assertCanonicalJson, canonicalize, sha256Ref } from '../canonical.mjs';
import { validateChildOperation } from '../child-operation.mjs';
import {
  E2B_BIRTH_MAX_VALIDITY_MS,
  E2B_BOOT_EVIDENCE_PATH,
  E2B_BOOT_READY_PATH,
  createE2BBirthRequest,
  e2bBirthRequestPaths,
  validateBootObservationEnvelope,
  validateE2BBirthAttestation,
  validateE2BBirthRequest,
} from '../../e2b-template/lib/runtime-contract.mjs';
import {
  createE2BRuntimeSdkIntegrityVerifier,
  isE2BRuntimeSdkIntegrityVerifier,
  isE2BRuntimeSdkProcessIntegrityVerifier,
  loadVerifiedE2BRuntimeSdk,
  validateE2BQualificationEvidence,
  verifyE2BCleanupQualificationProvenance,
  verifyE2BQualificationTrust,
} from '../e2b-qualification.mjs';
import {
  createE2BRuntimeSdkProcessBoundary,
  getE2BRuntimeSdkProcessSandboxIntegrityHash,
  isE2BRuntimeSdkProcessPreEntryFailure,
  isE2BRuntimeSdkProcessSandboxClass,
} from '../e2b-sdk-process.mjs';
import {
  assertManagedEffectAuthorityBinding, assertManagedEffectAuthorityCurrent,
  assertManagedEffectAuthorityScope,
  authorizeManagedEffect, isManagedEffectAuthority,
} from './e2b-managed-effect-authority.mjs';
import {
  assertFreshForkIdentity,
  networkPolicy,
  verifySavepointCapsule,
} from '../contracts.mjs';
import {
  RISK_FORK_MCP_RUNNER_REJECTION_SCHEMA,
  mcpWireResultRejectionCode,
  validateMcpWireResultRejectionEvidence,
} from '../mcp-transport-contract.mjs';
import {
  RiskForkProvider,
  createCleanupVerificationEvidence,
  createCleanupVerificationRequest,
  verifyCleanupVerificationRequest,
} from '../provider.mjs';
import {
  AGORAGENTIC_GENERATED_API_KEY_PATTERN,
  BEARER_CREDENTIAL_PATTERN,
  EMBEDDED_CREDENTIAL_TOKEN_PATTERN,
  GENERIC_CREDENTIAL_TOKEN_PATTERN,
  assertAllowedKeys,
  assertPlainObject,
  boundedInteger,
  cloneJson,
  deepFreeze,
  requireIsoDate,
  requireOpaqueRef,
  requireSha256Ref,
  requireString,
  safeEqual,
  securityPatternMatches,
  securityPatternsMatch,
} from '../util.mjs';
import { E2BCleanupJournal } from './e2b-cleanup-journal.mjs';
import {
  createImmutableWorkspaceExport,
  destroyImmutableWorkspaceExport,
  readImmutableWorkspaceExport,
  verifyImmutableWorkspaceExportDestroyed,
} from './e2b-workspace-export.mjs';

const IDENTITY_PATH = '/tmp/agoragentic-risk-fork-v1.identity.json';
const JOB_PATH = '/tmp/agoragentic-risk-fork-v1.job.json';
const RESULT_PATH = '/tmp/agoragentic-risk-fork-v1.result.json';
const WORKSPACE_ROOT = '/workspace/agoragentic-risk-fork-v1';
const DEFAULT_BOOTSTRAP_COMMAND =
  '/opt/agoragentic/risk-fork/bin/bootstrap --identity /tmp/agoragentic-risk-fork-v1.identity.json';
const DEFAULT_RUNNER_COMMAND = '/opt/agoragentic/risk-fork/bin/run';
const MAX_JOB_BYTES = 1024 * 1024;
const MAX_RESULT_BYTES = 4 * 1024 * 1024;
const MAX_ATTESTATION_BYTES = 128 * 1024;
const DEFAULT_BIRTH_ATTESTATION_TIMEOUT_MS = 10_000;
const MAX_RESULT_STREAM_IDLE_TIMEOUT_MS = 5_000;
// The host-owned SDK process has the same per-file write ceiling as the E2B
// adapter's default workspace budget. The aggregate budget remains separately
// configurable for collections of smaller files.
const SDK_PROCESS_WRITE_LIMIT_BYTES = 32 * 1024 * 1024;
const MIN_RESULT_STREAM_IDLE_TIMEOUT_MS = 50;
const MAX_JSON_NODES = 20_000;
const MAX_JSON_DEPTH = 50;
const MAX_LIST_PAGES = 100;
const EXECUTION_CLEANUP_MARGIN_MS = 5_000;
const PROFILE_METADATA_SCHEMA = 'agoragentic.risk-fork.e2b-clean-template.v1';
const MANAGED_PROFILE_METADATA_SCHEMA = 'agoragentic.risk-fork.e2b-clean-template.managed.v2';
const LIVE_QUALIFICATION_METADATA_SCHEMA = 'agoragentic.risk-fork.e2b-live-qualification.v1';
const EMPTY_WORKSPACE_DIGEST = sha256Ref([]);
// E2B SDK 2.64.0 defines this IPv4-shaped CIDR as its `allTraffic`
// sentinel and equates allowInternetAccess=false with denying it. Whether the
// provider also blocks every IPv6 path is deliberately not inferred from that
// SDK contract. Qualified mode additionally requires closed, exact-bound live
// evidence for both IP families and every mandatory lifecycle control.
const E2B_SDK_ALL_TRAFFIC_SENTINEL = '0.0.0.0/0';
const MAX_SANDBOX_METADATA_BYTES = 8 * 1024;
const E2B_RUNTIME_METADATA_KEYS = Object.freeze([
  'agoragentic.risk_fork.schema',
  'agoragentic.risk_fork.profile',
  'agoragentic.risk_fork.cleanup_ref',
  'agoragentic.risk_fork.capsule_hash',
  'agoragentic.risk_fork.workspace_manifest_hash',
  'agoragentic.risk_fork.identity_hash',
  'agoragentic.risk_fork.network_policy_hash',
  'agoragentic.risk_fork.template_hash',
  'agoragentic.risk_fork.bootstrap_artifact_hash',
  'agoragentic.risk_fork.runner_artifact_hash',
]);
const E2B_MANAGED_RUNTIME_METADATA_KEYS = Object.freeze([
  ...E2B_RUNTIME_METADATA_KEYS,
  'agoragentic.risk_fork.tenant_id_hash',
  'agoragentic.risk_fork.invocation_ref_hash',
  'agoragentic.risk_fork.provider_binding_hash',
  'agoragentic.risk_fork.provider_recovery_key',
]);
const E2B_LIVE_QUALIFICATION_METADATA_KEYS = Object.freeze([
  'agoragentic.risk_fork.profile',
  'agoragentic.risk_fork.run_hash',
]);
const E2B_RUNTIME_HASH_METADATA_KEYS = Object.freeze([
  'agoragentic.risk_fork.capsule_hash',
  'agoragentic.risk_fork.workspace_manifest_hash',
  'agoragentic.risk_fork.identity_hash',
  'agoragentic.risk_fork.network_policy_hash',
  'agoragentic.risk_fork.template_hash',
  'agoragentic.risk_fork.bootstrap_artifact_hash',
  'agoragentic.risk_fork.runner_artifact_hash',
]);
const E2B_CLEAN_METADATA_KEYS = new Set([
  ...E2B_RUNTIME_METADATA_KEYS,
  ...E2B_MANAGED_RUNTIME_METADATA_KEYS,
  ...E2B_LIVE_QUALIFICATION_METADATA_KEYS,
]);

export const E2B_SECURE_SNAPSHOT_PROFILE_UNAVAILABLE =
  'E2B_SECURE_SNAPSHOT_PROFILE_UNAVAILABLE';
export const E2B_LIVE_FORK_DISABLED_UNTRUSTED_WATCHER =
  'E2B_LIVE_FORK_DISABLED_UNTRUSTED_WATCHER';

function createDetachedArray(...values) {
  const output = Object.setPrototypeOf([], null);
  for (let index = 0; index < values.length; index += 1) {
    Object.defineProperty(output, index, {
      configurable: true,
      enumerable: true,
      value: values[index],
      writable: true,
    });
  }
  return output;
}

/**
 * Build the one fail-closed E2B sandbox-creation profile shared by the runtime
 * adapter and the live qualification harness. This only constructs local SDK
 * input; it performs no provider call and grants no production qualification.
 */
export function buildE2BCleanSandboxCreateOptions(input = {}) {
  if (input && typeof input === 'object' && utilTypes.isProxy(input)) {
    throw new TypeError('E2B clean sandbox creation input must not be a Proxy');
  }
  assertPlainObject(input, 'E2B clean sandbox creation input');
  if (Object.getOwnPropertySymbols(input).length > 0) {
    throw new TypeError('E2B clean sandbox creation input contains a symbol key');
  }
  const inputDescriptors = Object.getOwnPropertyDescriptors(input);
  for (const descriptor of Object.values(inputDescriptors)) {
    if (!descriptor.enumerable || descriptor.get || descriptor.set) {
      throw new TypeError(
        'E2B clean sandbox creation input contains a hidden or accessor-backed field',
      );
    }
  }
  const inputKeys = Object.keys(inputDescriptors);
  const unexpectedInputKeys = inputKeys.filter((key) => !['timeoutMs', 'metadata'].includes(key));
  if (unexpectedInputKeys.length > 0) {
    throw new TypeError('E2B clean sandbox creation input contains unsupported fields');
  }
  if (inputKeys.length !== 2
    || !Object.hasOwn(inputDescriptors, 'timeoutMs')
    || !Object.hasOwn(inputDescriptors, 'metadata')) {
    throw new TypeError('E2B clean sandbox creation input must contain exact required fields');
  }
  const timeoutMs = boundedInteger(
    inputDescriptors.timeoutMs.value,
    'E2B clean sandbox timeoutMs',
    {
      min: 1_000,
      max: 24 * 60 * 60 * 1_000,
    },
  );
  const rawMetadata = inputDescriptors.metadata.value;
  if (rawMetadata && typeof rawMetadata === 'object' && utilTypes.isProxy(rawMetadata)) {
    throw new TypeError('E2B clean sandbox metadata must not be a Proxy');
  }
  assertPlainObject(rawMetadata, 'E2B clean sandbox metadata');
  if (Object.getOwnPropertySymbols(rawMetadata).length > 0) {
    throw new TypeError('E2B clean sandbox metadata contains a symbol key');
  }
  const metadataDescriptors = Object.getOwnPropertyDescriptors(rawMetadata);
  for (const descriptor of Object.values(metadataDescriptors)) {
    if (!descriptor.enumerable || descriptor.get || descriptor.set) {
      throw new TypeError('E2B clean sandbox metadata contains a hidden or accessor field');
    }
  }
  const metadata = Object.create(null);
  const metadataEntries = Object.entries(metadataDescriptors).map(([key, descriptor]) => (
    [key, descriptor.value]
  ));
  if (metadataEntries.length > 32) {
    throw new TypeError('E2B clean sandbox metadata exceeds 32 entries');
  }
  for (const [key, value] of metadataEntries) {
    const normalizedKey = requireString(key, 'E2B clean sandbox metadata key', {
      maxLength: 200,
      pattern: /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/,
    });
    if (!E2B_CLEAN_METADATA_KEYS.has(normalizedKey)) {
      throw new TypeError('E2B clean sandbox metadata contains an unsupported key');
    }
    if (value && typeof value === 'object' && utilTypes.isProxy(value)) {
      throw new TypeError(`E2B clean sandbox metadata ${normalizedKey} must not be a Proxy`);
    }
    const normalizedValue = requireString(value, `E2B clean sandbox metadata ${normalizedKey}`, {
      maxLength: 1_024,
    });
    if (normalizedKey !== key || normalizedValue !== value
      || /[^\x20-\x7e]/.test(normalizedValue)) {
      throw new TypeError('E2B clean sandbox metadata must use exact printable ASCII strings');
    }
    metadata[normalizedKey] = normalizedValue;
  }
  const profile = metadata['agoragentic.risk_fork.profile'];
  const expectedMetadataKeys = profile === PROFILE_METADATA_SCHEMA
    ? E2B_RUNTIME_METADATA_KEYS
    : profile === MANAGED_PROFILE_METADATA_SCHEMA
      ? E2B_MANAGED_RUNTIME_METADATA_KEYS
    : profile === LIVE_QUALIFICATION_METADATA_SCHEMA
      ? E2B_LIVE_QUALIFICATION_METADATA_KEYS
      : null;
  if (!expectedMetadataKeys
    || metadataEntries.length !== expectedMetadataKeys.length
    || expectedMetadataKeys.some((key) => !(key in metadata))) {
    throw new TypeError('E2B clean sandbox metadata does not match a supported exact profile');
  }
  if (profile === PROFILE_METADATA_SCHEMA || profile === MANAGED_PROFILE_METADATA_SCHEMA) {
    const managed = profile === MANAGED_PROFILE_METADATA_SCHEMA;
    if (metadata['agoragentic.risk_fork.schema'] !== (managed ? 'v2' : 'v1')
      || !/^e2b_cleanup_ref_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        metadata['agoragentic.risk_fork.cleanup_ref'],
      )) {
      throw new TypeError('E2B clean sandbox runtime metadata binding is invalid');
    }
    for (const key of E2B_RUNTIME_HASH_METADATA_KEYS) {
      requireSha256Ref(metadata[key], `E2B clean sandbox metadata ${key}`);
    }
    if (managed) {
      requireSha256Ref(metadata['agoragentic.risk_fork.tenant_id_hash'], 'managed tenant hash');
      requireSha256Ref(metadata['agoragentic.risk_fork.invocation_ref_hash'], 'managed invocation hash');
      requireSha256Ref(metadata['agoragentic.risk_fork.provider_binding_hash'], 'managed provider binding hash');
      requireOpaqueRef(metadata['agoragentic.risk_fork.provider_recovery_key'], 'managed provider recovery key', { maxLength: 200 });
    }
  } else {
    requireSha256Ref(
      metadata['agoragentic.risk_fork.run_hash'],
      'E2B clean sandbox metadata run hash',
    );
  }
  if (Buffer.byteLength(JSON.stringify(metadata), 'utf8') > MAX_SANDBOX_METADATA_BYTES) {
    throw new TypeError('E2B clean sandbox metadata exceeds the byte limit');
  }
  assertCanonicalJson({ timeoutMs, metadata });
  const outputMetadata = Object.create(null);
  for (const key of expectedMetadataKeys) outputMetadata[key] = metadata[key];
  const network = Object.assign(Object.create(null), {
    // Keep the SDK-required Array brand while severing mutable inherited
    // Array.prototype hooks before the pinned SDK retains these values for
    // JSON serialization.
    allowOut: createDetachedArray(),
    denyOut: createDetachedArray(E2B_SDK_ALL_TRAFFIC_SENTINEL),
    allowPublicTraffic: false,
  });
  const lifecycle = Object.assign(Object.create(null), {
    onTimeout: 'kill',
    autoResume: false,
  });
  const iam = Object.assign(Object.create(null), { tokens: Object.create(null) });
  return deepFreeze(Object.assign(Object.create(null), {
    timeoutMs,
    secure: true,
    allowInternetAccess: false,
    network,
    lifecycle,
    metadata: outputMetadata,
    envs: Object.create(null),
    iam,
    volumeMounts: Object.create(null),
  }));
}

// The captured template watcher and its outbox run under the same sandbox UID
// as child code. Until the provider supplies a separately privileged producer
// plus externally verifiable privilege separation, production allocation must
// remain impossible from source. `offlineConformance` below is a mock-only seam
// requiring an injected SandboxClass and cannot carry qualification evidence.
const E2B_LIVE_FORK_SOURCE_ENABLED = false;

function secureSnapshotProfileUnavailable(operation) {
  const error = new Error(
    'E2B secure Risk Fork snapshot profile is unavailable; the adapter is fail-closed',
  );
  error.name = 'E2BSecureSnapshotProfileUnavailableError';
  error.code = E2B_SECURE_SNAPSHOT_PROFILE_UNAVAILABLE;
  error.operation = operation;
  error.provider = 'e2b-snapshot-v1';
  error.retryable = false;
  error.production_qualified = false;
  return error;
}

function reconciliationRequired(unresolved) {
  const error = new Error('E2B cleanup reconciliation remains unresolved; allocation is blocked');
  error.name = 'E2BCleanupReconciliationRequiredError';
  error.code = 'E2B_CLEANUP_RECONCILIATION_REQUIRED';
  error.unresolved_count = unresolved.length;
  error.retryable = true;
  error.production_qualified = false;
  return error;
}

const SECRET_KEY_PATTERN = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|credential|password|private[_-]?key|seed[_-]?phrase|wallet)/i;
const SECRET_VALUE_PATTERNS = Object.freeze([
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  BEARER_CREDENTIAL_PATTERN,
  AGORAGENTIC_GENERATED_API_KEY_PATTERN,
  EMBEDDED_CREDENTIAL_TOKEN_PATTERN,
  GENERIC_CREDENTIAL_TOKEN_PATTERN,
  /\be2b_[A-Za-z0-9_-]{12,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /[?&](?:api[_-]?key|access[_-]?token|authorization)=[^&\s]{8,}/i,
]);
const DANGEROUS_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

async function defaultSdkLoader() {
  assertE2BNodeRuntime();
  return import('e2b');
}

async function defaultSdkVersionLoader() {
  assertE2BNodeRuntime();
  const entry = fileURLToPath(import.meta.resolve('e2b'));
  let directory = path.dirname(entry);
  for (let depth = 0; depth < 8; depth += 1) {
    const manifestPath = path.join(directory, 'package.json');
    try {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (manifest.name === 'e2b') return manifest.version;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error('Unable to resolve the installed e2b package manifest');
}

function normalizeSandboxClass(moduleValue) {
  const Sandbox = moduleValue?.Sandbox
    ?? moduleValue?.default?.Sandbox
    ?? moduleValue?.default;
  if (!Sandbox || typeof Sandbox !== 'function') {
    throw new TypeError('The E2B SDK must export a Sandbox class');
  }
  return Sandbox;
}

function requireFixedCommand(value, field) {
  const command = requireString(value, field, { maxLength: 1_000 });
  if (command.includes('\0') || command.includes('\n') || command.includes('\r')) {
    throw new TypeError(`${field} must be one fixed command line`);
  }
  return command;
}

function notFoundStatus(error) {
  return error?.status
    ?? error?.statusCode
    ?? error?.response?.status
    ?? error?.cause?.status;
}

function isRemoteFileNotFound(error) {
  const status = notFoundStatus(error);
  const code = String(error?.code ?? '').toUpperCase();
  const name = String(error?.name ?? '').toUpperCase();
  return status === 404
    || code === 'ENOENT'
    || code === 'NOT_FOUND'
    || name === 'FILENOTFOUNDERROR';
}

function isSandboxNotFound(error) {
  const status = notFoundStatus(error);
  const code = String(error?.code ?? '').toUpperCase();
  const name = String(error?.name ?? '').toUpperCase();
  return status === 404
    || code === 'SANDBOX_NOT_FOUND'
    || name === 'SANDBOXNOTFOUNDERROR';
}

function errorCode(error, fallback) {
  return String(error?.code ?? error?.name ?? fallback).slice(0, 200);
}

async function withControllerDeadline(promise, timeoutMs) {
  let timeoutHandle;
  const timeout = new Promise((resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      const error = new Error(`E2B controller execution timeout after ${timeoutMs}ms`);
      error.code = 'E2B_CONTROLLER_EXECUTION_TIMEOUT';
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timeoutHandle);
  }
}

function resultStreamFailure(code, message, retainedBytes, maxBytes) {
  const error = new Error(message);
  error.code = code;
  error.retained_bytes = retainedBytes;
  error.max_bytes = maxBytes;
  error.retryable = false;
  error.production_qualified = false;
  return error;
}

async function withResultStreamDeadline(promise, timeoutMs, makeError) {
  let timeoutHandle;
  const timeout = new Promise((resolve, reject) => {
    timeoutHandle = setTimeout(() => reject(makeError()), Math.max(1, timeoutMs));
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timeoutHandle);
  }
}

async function readBoundedResultBytes(files, target, options, managedEffect = null) {
  const maxBytes = boundedInteger(options.maxBytes, 'result stream max bytes', {
    min: 1,
    max: MAX_RESULT_BYTES,
  });
  const totalTimeoutMs = boundedInteger(
    options.totalTimeoutMs,
    'result stream total timeout',
    { min: 1, max: 10 * 60 * 1_000 },
  );
  const idleTimeoutMs = boundedInteger(
    options.idleTimeoutMs,
    'result stream idle timeout',
    { min: 1, max: MAX_RESULT_STREAM_IDLE_TIMEOUT_MS },
  );
  const startedAt = performance.now();
  const controller = new AbortController();
  // A fixed backing buffer keeps provider-controlled chunk fragmentation from
  // turning a 4 MiB byte allowance into millions of retained Buffer objects.
  const retained = Buffer.alloc(maxBytes);
  let retainedBytes = 0;
  let reader;
  let failure;

  const remainingTotalMs = () => Math.floor(
    totalTimeoutMs - (performance.now() - startedAt),
  );
  const totalTimeoutError = () => resultStreamFailure(
    'E2B_RESULT_STREAM_TOTAL_TIMEOUT',
    `E2B runner result stream exceeded its ${totalTimeoutMs}ms total deadline`,
    retainedBytes,
    maxBytes,
  );
  const idleTimeoutError = () => resultStreamFailure(
    'E2B_RESULT_STREAM_IDLE_TIMEOUT',
    `E2B runner result stream stalled for ${idleTimeoutMs}ms`,
    retainedBytes,
    maxBytes,
  );

  try {
    const stream = await withResultStreamDeadline(
      files.read(target, {
        format: 'stream',
        requestTimeoutMs: totalTimeoutMs,
        streamIdleTimeoutMs: idleTimeoutMs,
        signal: controller.signal,
      }, managedEffect),
      totalTimeoutMs,
      totalTimeoutError,
    );
    if (!stream || typeof stream.getReader !== 'function') {
      throw resultStreamFailure(
        'E2B_RESULT_STREAM_INVALID',
        'E2B runner result did not expose the required byte stream',
        retainedBytes,
        maxBytes,
      );
    }
    reader = stream.getReader();
    if (!reader || typeof reader.read !== 'function' || typeof reader.cancel !== 'function') {
      throw resultStreamFailure(
        'E2B_RESULT_STREAM_INVALID',
        'E2B runner result stream reader is invalid',
        retainedBytes,
        maxBytes,
      );
    }

    while (true) {
      const remainingMs = remainingTotalMs();
      if (remainingMs <= 0) throw totalTimeoutError();
      const readTimeoutMs = Math.min(idleTimeoutMs, remainingMs);
      const makeTimeoutError = remainingMs <= idleTimeoutMs
        ? totalTimeoutError
        : idleTimeoutError;
      const next = await withResultStreamDeadline(
        Promise.resolve().then(() => reader.read()),
        readTimeoutMs,
        makeTimeoutError,
      );
      if (next?.done === true) break;
      const chunk = next?.value;
      if (!(chunk instanceof Uint8Array)) {
        throw resultStreamFailure(
          'E2B_RESULT_STREAM_INVALID',
          'E2B runner result stream emitted a non-byte chunk',
          retainedBytes,
          maxBytes,
        );
      }
      if (chunk.byteLength > maxBytes - retainedBytes) {
        const error = resultStreamFailure(
          'E2B_RESULT_STREAM_LIMIT_EXCEEDED',
          `E2B runner result exceeds ${maxBytes} bytes`,
          retainedBytes,
          maxBytes,
        );
        error.rejected_chunk_bytes = chunk.byteLength;
        throw error;
      }
      if (chunk.byteLength > 0) {
        // Copy only accepted bytes so a small view cannot retain an oversized
        // provider-owned backing buffer in the clean controller.
        retained.set(chunk, retainedBytes);
        retainedBytes += chunk.byteLength;
      }
    }
    return retained.subarray(0, retainedBytes);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (failure) {
      controller.abort(failure);
      if (reader && typeof reader.cancel === 'function') {
        const cancellation = Promise.resolve()
          .then(() => reader.cancel(failure))
          .catch(() => {});
        let cancellationTimer;
        await Promise.race([
          cancellation,
          new Promise((resolve) => {
            cancellationTimer = setTimeout(
              resolve,
              Math.min(idleTimeoutMs, 100),
            );
          }),
        ]);
        clearTimeout(cancellationTimer);
      }
    } else if (reader && typeof reader.releaseLock === 'function') {
      reader.releaseLock();
    }
  }
}

function assertStrictSecretFreeJson(value, field, limits = {}) {
  const maxBytes = limits.maxBytes ?? MAX_JOB_BYTES;
  let nodes = 0;
  const active = new Set();

  function walk(current, currentPath, depth) {
    nodes += 1;
    if (nodes > MAX_JSON_NODES) throw new TypeError(`${field} is too complex`);
    if (depth > MAX_JSON_DEPTH) throw new TypeError(`${field} is too deeply nested`);
    if (current === null || typeof current === 'boolean') return;
    if (typeof current === 'string') {
      if (securityPatternsMatch(SECRET_VALUE_PATTERNS, current)) {
        throw new TypeError(`${currentPath} contains secret-shaped material`);
      }
      return;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current) || !Number.isSafeInteger(current)) {
        throw new TypeError(`${currentPath} must be a finite safe integer`);
      }
      return;
    }
    if (!current || typeof current !== 'object') {
      throw new TypeError(`${currentPath} is not strict JSON`);
    }
    if (active.has(current)) throw new TypeError(`${currentPath} contains a cycle`);
    active.add(current);
    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        if (!Object.hasOwn(current, index)) throw new TypeError(`${currentPath} contains an array hole`);
        walk(current[index], `${currentPath}[${index}]`, depth + 1);
      }
    } else {
      assertPlainObject(current, currentPath);
      for (const [key, child] of Object.entries(current)) {
        if (securityPatternsMatch(SECRET_VALUE_PATTERNS, key)) {
          throw new TypeError(`${currentPath}.<key> contains secret-shaped material`);
        }
        if (DANGEROUS_JSON_KEYS.has(key)) {
          throw new TypeError(`${currentPath}.<key> is a forbidden JSON key`);
        }
        if (securityPatternMatches(SECRET_KEY_PATTERN, key)) {
          throw new TypeError(`${currentPath}.<key> is an authority or secret-bearing field`);
        }
        walk(child, `${currentPath}.<value>`, depth + 1);
      }
    }
    active.delete(current);
  }

  walk(value, field, 0);
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    throw new TypeError(`${field} exceeds ${maxBytes} bytes`);
  }
  return JSON.parse(serialized);
}

function assertCommandSucceeded(result, field) {
  assertPlainObject(result, field);
  if (result.exitCode !== 0 || result.error) throw new Error(`${field} failed`);
}

function commandMeasurements(result) {
  return {
    exit_code: Number.isSafeInteger(result?.exitCode) ? result.exitCode : null,
    stdout_bytes: typeof result?.stdout === 'string'
      ? Buffer.byteLength(result.stdout, 'utf8')
      : null,
    stderr_bytes: typeof result?.stderr === 'string'
      ? Buffer.byteLength(result.stderr, 'utf8')
      : null,
    raw_stdout_included: false,
    raw_stderr_included: false,
  };
}

function exactMetadata(record, forkIdentity, policy, trustedRuntime, templateHash) {
  const metadata = {
    'agoragentic.risk_fork.schema': 'v1',
    'agoragentic.risk_fork.profile': PROFILE_METADATA_SCHEMA,
    'agoragentic.risk_fork.cleanup_ref': record.cleanup_ref,
    'agoragentic.risk_fork.capsule_hash': record.capsule_hash,
    'agoragentic.risk_fork.workspace_manifest_hash': record.export_record.manifest_hash,
    'agoragentic.risk_fork.identity_hash': forkIdentity.identity_hash,
    'agoragentic.risk_fork.network_policy_hash': policy.policy_hash,
    'agoragentic.risk_fork.template_hash': templateHash,
    'agoragentic.risk_fork.bootstrap_artifact_hash': trustedRuntime.bootstrapArtifactHash,
    'agoragentic.risk_fork.runner_artifact_hash': trustedRuntime.runnerArtifactHash,
  };
  if (record.managed_binding) {
    metadata['agoragentic.risk_fork.schema'] = 'v2';
    metadata['agoragentic.risk_fork.profile'] = MANAGED_PROFILE_METADATA_SCHEMA;
    Object.assign(metadata, {
      'agoragentic.risk_fork.tenant_id_hash': record.managed_binding.tenant_id_hash,
      'agoragentic.risk_fork.invocation_ref_hash': record.managed_binding.invocation_ref_hash,
      'agoragentic.risk_fork.provider_binding_hash': record.managed_binding.provider_binding_hash,
      'agoragentic.risk_fork.provider_recovery_key': record.managed_binding.provider_recovery_key,
    });
  }
  // Every value is generated by the clean controller and is independently
  // validated before this point. Do not run the untrusted-payload scanner here:
  // E2B credentials and our non-secret cleanup references intentionally share
  // the `e2b_` prefix. Keep the provider metadata bounded instead.
  if (Buffer.byteLength(JSON.stringify(metadata), 'utf8') > 8_192) {
    throw new TypeError('E2B metadata exceeds 8192 bytes');
  }
  return metadata;
}

function normalizeManagedResourceContext(value) {
  if (value && typeof value === 'object' && utilTypes.isProxy(value)) {
    throw new TypeError('managed E2B resource context must not be a Proxy');
  }
  assertPlainObject(value, 'managed E2B resource context');
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError('managed E2B resource context contains a symbol key');
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const allowed = [
    'invocation_ref', 'tenant_id', 'provider_binding_hash',
    'provider_recovery_key', 'lease_kind', 'lease_generation', 'lease_expires_at',
  ];
  const keys = Object.keys(descriptors);
  if (keys.length !== allowed.length || allowed.some((key) => !Object.hasOwn(descriptors, key))) {
    throw new TypeError('managed E2B resource context must contain exact required fields');
  }
  for (const descriptor of Object.values(descriptors)) {
    if (!descriptor.enumerable || descriptor.get || descriptor.set) {
      throw new TypeError('managed E2B resource context must use enumerable data fields');
    }
  }
  const fields = Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]));
  const invocationRef = requireOpaqueRef(fields.invocation_ref, 'managed invocation_ref', { maxLength: 200 });
  const tenantId = requireOpaqueRef(fields.tenant_id, 'managed tenant_id', { maxLength: 200 });
  const normalized = {
    schema: 'agoragentic.risk-fork.e2b-managed-resource-binding.v1',
    tenant_id_hash: sha256Ref({ domain: 'risk-fork/e2b-managed-tenant/v1', value: tenantId }),
    invocation_ref_hash: sha256Ref({ domain: 'risk-fork/e2b-managed-invocation/v1', value: invocationRef }),
    provider_binding_hash: requireSha256Ref(fields.provider_binding_hash, 'managed provider_binding_hash'),
    provider_recovery_key: requireOpaqueRef(fields.provider_recovery_key, 'managed provider_recovery_key', { maxLength: 200 }),
  };
  requireString(fields.lease_kind, 'managed lease_kind', { maxLength: 40, pattern: /^(execution|cleanup|recovery)$/ });
  boundedInteger(fields.lease_generation, 'managed lease_generation', { min: 1, max: 2_147_483_647 });
  requireIsoDate(fields.lease_expires_at, 'managed lease_expires_at');
  return deepFreeze(normalized);
}

function stableManagedEffectBinding(value) {
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Object.freeze({
    tenant_id: descriptors.tenant_id.value,
    invocation_ref: descriptors.invocation_ref.value,
    provider_binding_hash: descriptors.provider_binding_hash.value,
    provider_recovery_key: descriptors.provider_recovery_key.value,
  });
}

function assertSameManagedBinding(expected, actual) {
  if (!expected || !actual || !safeEqual(sha256Ref(expected), sha256Ref(actual))) {
    const error = new Error('E2B managed resource context binding mismatch');
    error.code = 'E2B_MANAGED_RESOURCE_BINDING_MISMATCH';
    throw error;
  }
}

function assertExactMetadata(actual, expected, field) {
  assertPlainObject(actual, `${field}.metadata`);
  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  if (actualKeys.length !== expectedKeys.length
    || actualKeys.some((key, index) => key !== expectedKeys[index])) {
    throw new Error(`${field} metadata does not exactly match the clean-controller request`);
  }
  for (const key of expectedKeys) {
    if (actual[key] !== expected[key]) throw new Error(`${field} metadata binding mismatch`);
  }
}

export function validateE2BSandboxInfo(info, expected = {}) {
  const field = expected.field ?? 'E2B sandbox';
  assertPlainObject(info, field);
  const sandboxId = requireString(
    info.sandboxId ?? info.sandboxID,
    `${field}.sandboxId`,
    { maxLength: 500 },
  );
  if (sandboxId !== expected.sandboxId) throw new Error(`${field} sandbox identity mismatch`);
  const templateId = requireString(
    info.templateId ?? info.templateID,
    `${field}.templateId`,
    { maxLength: 500 },
  );
  if (templateId !== expected.templateId) throw new Error(`${field} clean template identity mismatch`);
  if (info.state !== 'running') throw new Error(`${field} is not running`);
  if (info.allowInternetAccess !== false) {
    throw new Error(`${field} does not prove allowInternetAccess=false`);
  }
  assertPlainObject(info.network, `${field}.network`);
  if (!Array.isArray(info.network.allowOut) || info.network.allowOut.length !== 0) {
    throw new Error(`${field} reports outbound network allowances`);
  }
  if (!Array.isArray(info.network.denyOut)
    || info.network.denyOut.length !== 1
    || info.network.denyOut[0] !== E2B_SDK_ALL_TRAFFIC_SENTINEL) {
    throw new Error(`${field} does not report the exact deny-all network rule`);
  }
  if (info.network.allowPublicTraffic !== false) {
    throw new Error(`${field} does not prove public traffic is disabled`);
  }
  assertPlainObject(info.lifecycle, `${field}.lifecycle`);
  if (info.lifecycle.onTimeout !== 'kill' || info.lifecycle.autoResume !== false) {
    throw new Error(`${field} does not prove kill-on-timeout with auto-resume disabled`);
  }
  if (!Array.isArray(info.volumeMounts) || info.volumeMounts.length !== 0) {
    throw new Error(`${field} does not prove zero persistent mounts`);
  }
  assertExactMetadata(info.metadata, expected.metadata, field);
  const parsedEndAt = info.endAt instanceof Date ? info.endAt.getTime() : Date.parse(info.endAt);
  const hardExpiresAtMs = expected.hardExpiresAtMs
    ?? expected.createdAtMs + expected.ttlMs;
  if (!Number.isFinite(parsedEndAt)
    || parsedEndAt <= expected.createdAtMs
    || parsedEndAt > hardExpiresAtMs + 5_000) {
    throw new Error(`${field} TTL deadline is outside the clean-controller bound`);
  }
  if (expected.leaseRequestedAtMs !== undefined
    && expected.leaseTimeoutMs !== undefined) {
    const expectedLeaseEnd = expected.leaseRequestedAtMs + expected.leaseTimeoutMs;
    if (parsedEndAt < expectedLeaseEnd - 5_000 || parsedEndAt > expectedLeaseEnd + 5_000) {
      throw new Error(`${field} provider lease deadline does not match the requested timeout`);
    }
  }
  const observation = {
    sandbox_id_hash: sha256Ref(sandboxId),
    template_id_hash: sha256Ref(templateId),
    metadata_hash: sha256Ref(expected.metadata),
    network_status: 'exact_sdk_ipv4_sentinel_observed_ipv6_unqualified',
    volume_mount_status: 'provider_reported_zero_observed',
    lifecycle_status: 'provider_reported_kill_no_auto_resume_observed',
    deadline: new Date(parsedEndAt).toISOString(),
  };
  return deepFreeze({ ...observation, observation_hash: sha256Ref(observation) });
}

function birthHandshakeError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.retryable = false;
  error.production_qualified = false;
  return error;
}

function liveForkDisabledUntrustedWatcher(operation) {
  const error = new Error(
    'E2B live Risk Fork allocation is disabled: the captured birth watcher is not a trusted authority boundary',
  );
  error.name = 'E2BLiveForkDisabledUntrustedWatcherError';
  error.code = E2B_LIVE_FORK_DISABLED_UNTRUSTED_WATCHER;
  error.operation = operation;
  error.provider = 'e2b-clean-template-v1';
  error.retryable = false;
  error.production_qualified = false;
  return error;
}

function parseCanonicalRuntimeEnvelope(bytes, field, maxBytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 3 || bytes.byteLength > maxBytes) {
    throw birthHandshakeError(
      'E2B_BIRTH_ARTIFACT_INVALID',
      `${field} is missing or outside its byte bound`,
    );
  }
  const text = Buffer.from(bytes).toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw birthHandshakeError('E2B_BIRTH_ARTIFACT_INVALID', `${field} is not valid JSON`);
  }
  if (text !== `${canonicalize(parsed)}\n`) {
    throw birthHandshakeError(
      'E2B_BIRTH_ARTIFACT_INVALID',
      `${field} bytes are not canonical`,
    );
  }
  return parsed;
}

async function assertRemoteBirthArtifactAbsent(files, target, timeoutMs) {
  try {
    await readBoundedResultBytes(files, target, {
      maxBytes: MAX_ATTESTATION_BYTES,
      totalTimeoutMs: Math.max(1, timeoutMs),
      idleTimeoutMs: Math.max(1, Math.min(250, timeoutMs)),
    });
  } catch (error) {
    if (isRemoteFileNotFound(error)) return;
    throw birthHandshakeError(
      'E2B_BIRTH_PREFLIGHT_AMBIGUOUS',
      `E2B birth preflight could not prove ${target} absent`,
    );
  }
  throw birthHandshakeError(
    'E2B_BIRTH_PREEXISTING_STATE',
    `E2B birth preflight found preexisting state at ${target}`,
  );
}

/**
 * Complete the one-use handshake with the captured template birth watcher.
 * The caller must first exact-bind Sandbox.getInfo and must not upload identity,
 * workspace data, commands, credentials, or other authority before this returns.
 */
export async function performE2BSandboxBirthHandshake(options = {}) {
  const sandbox = options.sandbox;
  if (!sandbox || typeof sandbox !== 'object' || !sandbox.files) {
    throw new TypeError('E2B birth handshake requires an allocated sandbox filesystem');
  }
  const files = sandbox.files;
  if (typeof files.write !== 'function' || typeof files.read !== 'function') {
    throw new TypeError('E2B birth handshake requires file write and read operations');
  }
  const sandboxId = requireOpaqueRef(options.sandboxId, 'E2B birth sandboxId', {
    maxLength: 500,
  });
  if (sandbox.sandboxId != null && sandbox.sandboxId !== sandboxId) {
    throw new Error('E2B birth sandbox identity does not match the allocated handle');
  }
  assertPlainObject(options.metadata, 'E2B birth provider metadata');
  const templateId = requireOpaqueRef(options.templateId, 'E2B birth templateId', {
    maxLength: 500,
  });
  const templateEvidenceHash = requireSha256Ref(
    options.templateEvidenceHash,
    'E2B birth templateEvidenceHash',
  );
  const templateProvenanceHash = requireSha256Ref(
    options.templateProvenanceHash,
    'E2B birth templateProvenanceHash',
  );
  const bootstrapArtifactHash = requireSha256Ref(
    options.bootstrapArtifactHash,
    'E2B birth bootstrapArtifactHash',
  );
  const runnerArtifactHash = requireSha256Ref(
    options.runnerArtifactHash,
    'E2B birth runnerArtifactHash',
  );
  const clock = options.clock ?? (() => new Date());
  if (typeof clock !== 'function') throw new TypeError('E2B birth handshake clock is invalid');
  const allocationStartedAt = new Date(options.allocationStartedAt);
  if (!Number.isFinite(allocationStartedAt.getTime())) {
    throw new TypeError('E2B birth allocationStartedAt is invalid');
  }
  const timeoutMs = boundedInteger(
    options.timeoutMs ?? DEFAULT_BIRTH_ATTESTATION_TIMEOUT_MS,
    'E2B birth attestation timeout',
    { min: 50, max: E2B_BIRTH_MAX_VALIDITY_MS },
  );
  const wallStartedAt = performance.now();
  const remainingMs = () => Math.floor(timeoutMs - (performance.now() - wallStartedAt));
  const now = new Date(clock());
  if (!Number.isFinite(now.getTime())
    || now.getTime() < allocationStartedAt.getTime()
    || now.getTime() >= allocationStartedAt.getTime() + E2B_BIRTH_MAX_VALIDITY_MS) {
    throw birthHandshakeError(
      'E2B_BIRTH_ALLOCATION_STALE',
      'E2B birth request cannot be opened outside the post-allocation validity window',
    );
  }
  const request = createE2BBirthRequest({
    sandbox_id_hash: sha256Ref(sandboxId),
    provider_metadata_hash: sha256Ref(options.metadata),
    template_id_hash: sha256Ref(templateId),
    template_evidence_hash: templateEvidenceHash,
    template_provenance_hash: templateProvenanceHash,
    allocation_started_at: allocationStartedAt.toISOString(),
    expires_at: new Date(
      allocationStartedAt.getTime() + E2B_BIRTH_MAX_VALIDITY_MS,
    ).toISOString(),
    birth_nonce: randomUUID(),
  });
  const paths = e2bBirthRequestPaths(request.request_hash);
  for (const target of [
    E2B_BOOT_EVIDENCE_PATH,
    E2B_BOOT_READY_PATH,
    paths.request,
    paths.trigger,
    paths.consumed,
    paths.consumed_trigger,
    paths.attestation,
  ]) {
    const remaining = remainingMs();
    if (remaining <= 0) {
      throw birthHandshakeError(
        'E2B_BIRTH_ATTESTATION_TIMEOUT',
        'E2B birth preflight exceeded its controller deadline',
      );
    }
    await assertRemoteBirthArtifactAbsent(files, target, remaining);
  }

  await files.write(paths.request, `${canonicalize(request)}\n`);
  await files.write(paths.trigger, `${request.request_hash}\n`);
  let attestationBytes;
  while (remainingMs() > 0) {
    const remaining = remainingMs();
    try {
      attestationBytes = await readBoundedResultBytes(files, paths.attestation, {
        maxBytes: MAX_ATTESTATION_BYTES,
        totalTimeoutMs: Math.max(1, remaining),
        idleTimeoutMs: Math.max(1, Math.min(250, remaining)),
      });
      break;
    } catch (error) {
      if (!isRemoteFileNotFound(error)) {
        throw birthHandshakeError(
          'E2B_BIRTH_ATTESTATION_AMBIGUOUS',
          'E2B birth attestation could not be read unambiguously',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(25, remaining)));
    }
  }
  if (!attestationBytes) {
    throw birthHandshakeError(
      'E2B_BIRTH_ATTESTATION_TIMEOUT',
      'E2B birth watcher did not attest before the controller deadline',
    );
  }
  const remaining = remainingMs();
  if (remaining <= 0) {
    throw birthHandshakeError(
      'E2B_BIRTH_ATTESTATION_TIMEOUT',
      'E2B birth evidence read exceeded the controller deadline',
    );
  }
  let bootEvidenceBytes;
  try {
    bootEvidenceBytes = await readBoundedResultBytes(files, E2B_BOOT_EVIDENCE_PATH, {
      maxBytes: MAX_ATTESTATION_BYTES,
      totalTimeoutMs: Math.max(1, remaining),
      idleTimeoutMs: Math.max(1, Math.min(250, remaining)),
    });
  } catch {
    throw birthHandshakeError(
      'E2B_BIRTH_ATTESTATION_AMBIGUOUS',
      'E2B birth attestation exists without readable boot evidence',
    );
  }
  const attestationValue = parseCanonicalRuntimeEnvelope(
    attestationBytes,
    'E2B birth attestation',
    MAX_ATTESTATION_BYTES,
  );
  const bootEvidenceValue = parseCanonicalRuntimeEnvelope(
    bootEvidenceBytes,
    'E2B boot evidence',
    MAX_ATTESTATION_BYTES,
  );
  const verifiedAt = new Date(clock());
  const verifiedRequest = validateE2BBirthRequest(request, {
    sandboxIdHash: sha256Ref(sandboxId),
    providerMetadataHash: sha256Ref(options.metadata),
    templateIdHash: sha256Ref(templateId),
    templateEvidenceHash,
    templateProvenanceHash,
    allocationStartedAt: allocationStartedAt.toISOString(),
    requestHash: request.request_hash,
    now: verifiedAt,
  });
  const bootEvidence = validateBootObservationEnvelope(bootEvidenceValue, {
    now: verifiedAt,
    bootstrapArtifactHash,
    runnerArtifactHash,
  });
  const attestation = validateE2BBirthAttestation(attestationValue, {
    request: verifiedRequest,
    bootEvidence,
    bootstrapArtifactHash,
    runnerArtifactHash,
    now: verifiedAt,
  });
  return deepFreeze({
    request: verifiedRequest,
    request_path: paths.request,
    trigger_path: paths.trigger,
    attestation,
    bootEvidence,
  });
}

function validateSourceAttestation(result, request, expected = {}) {
  assertPlainObject(result, 'authority-free source attestation');
  assertAllowedKeys(result, [
    'schema',
    'status',
    'request_hash',
    'evidence_ref',
    'evidence_hash',
    'workspace_digest',
    'workspace_manifest_hash',
    'trusted_bootstrap_artifact_hash',
    'trusted_runner_artifact_hash',
    'claims',
  ], 'authority-free source attestation');
  if (result.schema !== 'agoragentic.risk-fork.authority-free-source-attestation.v1'
    || result.status !== 'verified') {
    throw new Error('An externally verified authority-free source attestation is required');
  }
  for (const [field, wanted] of [
    ['request_hash', request.request_hash],
    ['workspace_digest', request.workspace_digest],
    ['workspace_manifest_hash', request.workspace_manifest_hash],
    ['trusted_bootstrap_artifact_hash', expected.trustedBootstrapArtifactHash],
    ['trusted_runner_artifact_hash', expected.trustedRunnerArtifactHash],
  ]) {
    requireSha256Ref(result[field], `authority-free source attestation.${field}`);
    if (!safeEqual(result[field], wanted)) {
      throw new Error(`Authority-free source attestation binding mismatch: ${field}`);
    }
  }
  requireOpaqueRef(result.evidence_ref, 'authority-free source attestation.evidence_ref');
  requireSha256Ref(result.evidence_hash, 'authority-free source attestation.evidence_hash');
  assertAllowedKeys(result.claims, [
    'authority_free',
    'credentials_absent',
    'wallet_material_absent',
    'execution_authority_absent',
    'workspace_manifest_verified',
    'immutable_export_verified',
    'trusted_runtime_artifacts_verified',
  ], 'authority-free source attestation.claims');
  for (const claim of [
    'authority_free',
    'credentials_absent',
    'wallet_material_absent',
    'execution_authority_absent',
    'workspace_manifest_verified',
    'immutable_export_verified',
    'trusted_runtime_artifacts_verified',
  ]) {
    if (result.claims[claim] !== true) {
      throw new Error(`Authority-free source attestation must verify ${claim}`);
    }
  }
  const normalized = cloneJson(result);
  return deepFreeze({ ...normalized, attestation_hash: sha256Ref(normalized) });
}

const BOOTSTRAP_CLAIMS = Object.freeze([
  'inherited_parent_processes_absent',
  'unauthorized_environment_absent',
  'credential_files_absent',
  'wallet_signing_material_absent',
  'inherited_authority_records_absent',
  'persistent_mounts_absent',
  'unauthorized_sockets_absent',
  'network_policy_enforced',
  'fresh_fork_identity_verified',
  'fresh_session_nonce_verified',
  'fresh_entropy_verified',
  'workspace_manifest_verified',
  'trusted_runtime_artifacts_verified',
]);

function parseBootstrapAttestation(commandResult, expected, now) {
  assertCommandSucceeded(commandResult, 'E2B trusted bootstrap command');
  if (typeof commandResult.stdout !== 'string'
    || Buffer.byteLength(commandResult.stdout, 'utf8') > MAX_ATTESTATION_BYTES) {
    throw new Error('E2B bootstrap attestation is missing or oversized');
  }
  let result;
  try {
    result = JSON.parse(commandResult.stdout);
  } catch {
    throw new Error('E2B trusted bootstrap returned invalid JSON');
  }
  assertPlainObject(result, 'E2B child bootstrap attestation');
  assertAllowedKeys(result, [
    'schema',
    'phase',
    'status',
    'bootstrap_request_hash',
    'child_sandbox_id_hash',
    'template_id_hash',
    'template_evidence_hash',
    'capsule_hash',
    'identity_hash',
    'network_policy_hash',
    'metadata_hash',
    'workspace_digest',
    'trusted_bootstrap_artifact_hash',
    'trusted_runner_artifact_hash',
    'boot_evidence_hash',
    'attested_at',
    'expires_at',
    'claims',
  ], 'E2B child bootstrap attestation');
  if (result.schema !== 'agoragentic.risk-fork.child-bootstrap-attestation.v1'
    || result.phase !== expected.phase
    || result.status !== 'verified') {
    throw new Error(`E2B ${expected.phase} bootstrap attestation is not verified`);
  }
  for (const [field, wanted] of Object.entries({
    bootstrap_request_hash: expected.bootstrapRequestHash,
    child_sandbox_id_hash: sha256Ref(expected.sandboxId),
    template_id_hash: sha256Ref(expected.templateId),
    template_evidence_hash: expected.templateHash,
    capsule_hash: expected.capsuleHash,
    identity_hash: expected.identityHash,
    network_policy_hash: expected.networkPolicyHash,
    metadata_hash: sha256Ref(expected.metadata),
    workspace_digest: expected.workspaceDigest,
    trusted_bootstrap_artifact_hash: expected.bootstrapArtifactHash,
    trusted_runner_artifact_hash: expected.runnerArtifactHash,
  })) {
    requireSha256Ref(result[field], `child bootstrap attestation.${field}`);
    if (!safeEqual(result[field], wanted)) {
      throw new Error(`E2B child bootstrap attestation binding mismatch: ${field}`);
    }
  }
  if (result.boot_evidence_hash !== undefined) {
    requireSha256Ref(result.boot_evidence_hash, 'child bootstrap attestation.boot_evidence_hash');
    if (expected.bootEvidenceHash
      && !safeEqual(result.boot_evidence_hash, expected.bootEvidenceHash)) {
      throw new Error('E2B child bootstrap attestation binding mismatch: boot_evidence_hash');
    }
  } else if (expected.requireBootEvidence === true) {
    throw new Error('E2B child bootstrap attestation is missing boot evidence binding');
  }
  assertPlainObject(result.claims, 'E2B child bootstrap attestation.claims');
  assertAllowedKeys(result.claims, BOOTSTRAP_CLAIMS, 'E2B child bootstrap attestation.claims');
  for (const claim of BOOTSTRAP_CLAIMS) {
    if (result.claims[claim] !== true) {
      throw new Error(`E2B child bootstrap attestation must verify ${claim}`);
    }
  }
  const attestedAt = Date.parse(result.attested_at);
  const expiresAt = Date.parse(result.expires_at);
  if (!Number.isFinite(attestedAt)
    || !Number.isFinite(expiresAt)
    || attestedAt > now.getTime()
    || now.getTime() - attestedAt > 60_000
    || expiresAt <= now.getTime()
    || expiresAt > attestedAt + 5 * 60_000) {
    throw new Error('E2B child bootstrap attestation is stale or has an invalid validity window');
  }
  const normalized = cloneJson(result);
  return deepFreeze({ ...normalized, attestation_hash: sha256Ref(normalized) });
}

function parseRunnerResult(value, expected) {
  assertPlainObject(value, 'E2B runner result');
  const bindingKeys = [
    'schema',
    'status',
    'job_id',
    'job_hash',
    'parent_state_hash',
    'capsule_hash',
    'identity_hash',
    'provider_ref',
    'template_id_hash',
    'mcp_phase',
    'mcp_server_ref',
    'tool_name',
    'effective_arguments_hash',
    'network_policy_hash',
    'operation_hash',
    'execution_mode',
    'trusted_runner_artifact_hash',
    'expected_result_schema_hash',
  ];
  const rejectionResult = value.schema === RISK_FORK_MCP_RUNNER_REJECTION_SCHEMA;
  assertAllowedKeys(value, rejectionResult
    ? [
        ...bindingKeys,
        'rejection_code',
        'rejection_evidence',
        'rejection_evidence_hash',
      ]
    : [...bindingKeys, 'commit_candidate', 'commit_candidate_hash'], 'E2B runner result');
  const expectedKeyCount = bindingKeys.length + (rejectionResult ? 3 : 2);
  if (Object.keys(value).length !== expectedKeyCount) {
    throw new Error('E2B trusted runner result is missing required fields');
  }
  if (rejectionResult) {
    if (value.status !== 'rejected' || expected.operation_kind !== 'mcp_http_phase') {
      throw new Error('E2B trusted runner returned an unsupported rejection envelope');
    }
    for (const [field, wanted] of Object.entries(expected)) {
      if (field === 'operation_kind') continue;
      if (value[field] !== wanted) throw new Error(`E2B runner result binding mismatch: ${field}`);
    }
    const rejectionEvidence = validateMcpWireResultRejectionEvidence(
      value.rejection_evidence,
      expected.mcp_phase,
    );
    const rejectionCode = mcpWireResultRejectionCode(
      rejectionEvidence,
      expected.mcp_phase,
    );
    if (value.rejection_code !== rejectionCode) {
      throw new Error('E2B runner rejection code does not match its typed evidence');
    }
    const rejectionEvidenceHash = requireSha256Ref(
      value.rejection_evidence_hash,
      'E2B runner rejection evidence hash',
    );
    if (!safeEqual(rejectionEvidenceHash, sha256Ref(rejectionEvidence))) {
      throw new Error('E2B runner rejection evidence hash mismatch');
    }
    return deepFreeze({
      ...cloneJson(value),
      rejection_evidence: rejectionEvidence,
    });
  }
  if (value.schema !== 'agoragentic.risk-fork.runner-result.v1'
    || value.status !== 'completed') {
    throw new Error('E2B trusted runner returned an unsupported result envelope');
  }
  for (const [field, wanted] of Object.entries(expected)) {
    if (field === 'operation_kind') continue;
    if (value[field] !== wanted) throw new Error(`E2B runner result binding mismatch: ${field}`);
  }
  const candidate = assertStrictSecretFreeJson(
    value.commit_candidate,
    'E2B runner commit candidate',
    { maxBytes: MAX_RESULT_BYTES },
  );
  const candidateHash = requireSha256Ref(
    value.commit_candidate_hash,
    'E2B runner commit_candidate_hash',
  );
  if (!safeEqual(candidateHash, sha256Ref(candidate))) {
    throw new Error('E2B runner commit candidate hash mismatch');
  }
  return deepFreeze({ ...cloneJson(value), commit_candidate: candidate });
}

function makeCapabilities(configured, qualificationEvidencePresent = false) {
  if (!configured) {
    return {
      supports_memory_snapshot: false,
      supports_filesystem_snapshot: false,
      supports_live_fork: false,
      supports_network_policy: false,
      supports_egress_allowlist: false,
      supports_runtime_attestation: false,
      supports_suspend_resume: false,
      supports_verified_destruction: false,
      supports_hard_ttl: false,
      supports_idle_ttl: false,
      supports_max_execution_time: false,
      supports_automatic_credential_expiry: false,
      child_credentials_mode: 'unknown',
      isolation_class: 'secure_snapshot_profile_unavailable',
      adapter_implementation: 'blocked_secure_profile_unavailable',
      mock_conformance: 'fail_closed_only',
      credentialed_provider_validation: 'not_run',
      containment_claim: 'not_verified',
    };
  }
  return {
    supports_memory_snapshot: false,
    supports_filesystem_snapshot: true,
    supports_live_fork: false,
    supports_network_policy: false,
    supports_egress_allowlist: false,
    supports_runtime_attestation: false,
    supports_suspend_resume: false,
    supports_verified_destruction: false,
    supports_hard_ttl: false,
    supports_idle_ttl: false,
    supports_max_execution_time: false,
    supports_automatic_credential_expiry: false,
    child_credentials_mode: 'prohibited',
    isolation_class: 'e2b_live_fork_blocked_untrusted_same_uid_watcher',
    adapter_implementation: 'source_wired_default_off',
    mock_conformance: 'handshake_mechanics_only_untrusted',
    credentialed_provider_validation: qualificationEvidencePresent
      ? 'evidence_present_activation_blocked'
      : 'not_run',
    containment_claim: 'not_verified',
  };
}

export class E2BRiskForkAdapter extends RiskForkProvider {
  #offlineConformance;

  #SandboxClass;

  #sdkLoader;

  #sdkVersion;

  #sdkVersionLoader;

  #sdkVersionVerified;

  #sdkIntegrityVerifier;

  #sdkIntegrityVerified;

  #sdkProcessBoundary;

  #qualificationState;

  #qualificationExpiryObserved;

  #cleanupPolicy;

  #managedResourceBindingRequired;

  #managedRecordIds;

  #managedResourceObjects;

  #managedResourceBindings;

  #managedResourceRefs;

  #cleanupOnlyRecords;

  #managedCleanupBoundary;

  constructor(options = {}) {
    if (options.managedResourceBindingRequired !== undefined
      && typeof options.managedResourceBindingRequired !== 'boolean') {
      throw new TypeError('managedResourceBindingRequired must be boolean');
    }
    const templateProvenanceCandidate = options.cleanTemplateProvenanceHash
      ?? options.qualificationEvidence?.template?.provenance_hash;
    const profileValues = [
      options.cleanTemplateId,
      options.cleanTemplateHash,
      templateProvenanceCandidate,
      options.workspaceExportDirectory,
      options.cleanupJournalDirectory,
    ];
    const configured = profileValues.every((value) => value !== undefined && value !== null);
    if (!configured && profileValues.some((value) => value !== undefined && value !== null)) {
      throw new TypeError(
        'cleanTemplateId, cleanTemplateHash, cleanTemplateProvenanceHash, workspaceExportDirectory, and cleanupJournalDirectory are required together',
      );
    }
    if (!configured && options.qualificationEvidence != null) {
      throw new TypeError('E2B qualification evidence requires the complete clean-template profile');
    }
    const hasQualificationTrust = options.qualificationTrust != null;
    const hasQualificationVerifier = options.qualificationTrustVerifier != null;
    if (hasQualificationTrust !== hasQualificationVerifier) {
      throw new TypeError('E2B qualification trust and its verifier are required together');
    }
    if (options.trustedAdapterArtifactHash != null
      && (options.qualificationEvidence == null || !hasQualificationTrust)) {
      throw new TypeError('trustedAdapterArtifactHash requires qualification evidence and signed trust');
    }
    const expectedBindings = Object.freeze({
      templateId: options.cleanTemplateId,
      templateHash: options.cleanTemplateHash,
      bootstrapArtifactHash: options.trustedBootstrapArtifactHash,
      runnerArtifactHash: options.trustedRunnerArtifactHash,
      ...(options.trustedAdapterArtifactHash == null
        ? {} : { adapterArtifactHash: options.trustedAdapterArtifactHash }),
    });
    let cleanupProvenance = null;
    let qualificationCurrent = true;
    let qualificationEvidence = null;
    let qualificationTrust = null;
    try {
      if (options.qualificationEvidence != null) {
        qualificationEvidence = validateE2BQualificationEvidence(
          options.qualificationEvidence, expectedBindings,
          options.externalQualificationObservationVerifier ?? null,
        );
        if (hasQualificationTrust) {
          qualificationTrust = verifyE2BQualificationTrust(
            qualificationEvidence, options.qualificationTrust,
            options.qualificationTrustVerifier, expectedBindings,
            options.externalQualificationObservationVerifier ?? null,
          );
        }
      }
    } catch (error) {
      if (error?.code !== 'E2B_QUALIFICATION_OBSERVATION_EXPIRED' || !hasQualificationTrust) throw error;
      // Expiry alone may enter historical cleanup recovery. The historical
      // verifier still checks the entire chain before construction succeeds.
      cleanupProvenance = verifyE2BCleanupQualificationProvenance(
        options.qualificationEvidence, options.qualificationTrust,
        options.qualificationTrustVerifier, expectedBindings,
        options.externalQualificationObservationVerifier ?? null,
      );
      qualificationEvidence = cleanupProvenance.evidence;
      qualificationTrust = cleanupProvenance.trust;
      qualificationCurrent = false;
    }
    if (!qualificationEvidence && (hasQualificationTrust || hasQualificationVerifier)) {
      throw new TypeError('E2B qualification trust requires qualification evidence');
    }
    if (!qualificationEvidence && options.externalQualificationObservationVerifier != null) {
      throw new TypeError(
        'E2B external qualification observation verifier requires qualification evidence',
      );
    }
    const qualificationEligible = qualificationEvidence?.status === 'verified'
      && qualificationTrust !== null && qualificationCurrent;
    if (qualificationEvidence
      && templateProvenanceCandidate !== qualificationEvidence.template.provenance_hash) {
      throw new TypeError('cleanTemplateProvenanceHash does not match qualification evidence');
    }
    const offlineConformance = options.offlineConformance === true;
    const defaultProviderId = configured ? 'e2b-clean-template-v1' : 'e2b-snapshot-v1';
    const providerId = options.providerId ?? defaultProviderId;
    super({
      id: providerId,
      capabilities: makeCapabilities(configured, qualificationEligible),
    });
    this.#managedResourceBindingRequired = options.managedResourceBindingRequired === true;
    this.#managedRecordIds = new Set();
    this.#managedResourceObjects = new WeakSet();
    this.#managedResourceBindings = new WeakMap();
    this.#managedResourceRefs = new Set();
    this.#cleanupOnlyRecords = new Map();
    this.#managedCleanupBoundary = null;
    if (!offlineConformance && options.providerId !== undefined) {
      throw new TypeError('providerId overrides are restricted to offlineConformance fixtures');
    }
    if (typeof options.verifyAuthorityFreeSource !== 'function') {
      throw new TypeError('verifyAuthorityFreeSource must be an external clean-controller verifier');
    }
    if (options.SandboxClass !== undefined && typeof options.SandboxClass !== 'function') {
      throw new TypeError('SandboxClass must be a class');
    }
    if (options.offlineConformance !== undefined
      && typeof options.offlineConformance !== 'boolean') {
      throw new TypeError('offlineConformance must be boolean');
    }
    if (offlineConformance && typeof options.SandboxClass !== 'function') {
      throw new TypeError('offlineConformance requires an injected SandboxClass');
    }
    if (offlineConformance && qualificationEvidence) {
      throw new TypeError('offlineConformance cannot carry E2B qualification evidence or trust');
    }
    if (options.sdkLoader !== undefined && typeof options.sdkLoader !== 'function') {
      throw new TypeError('sdkLoader must be a function');
    }
    if (options.sdkVersionLoader !== undefined && typeof options.sdkVersionLoader !== 'function') {
      throw new TypeError('sdkVersionLoader must be a function');
    }
    if (options.sdkVersion !== undefined && typeof options.sdkVersion !== 'string') {
      throw new TypeError('sdkVersion must be a string');
    }
    if (options.sdkIntegrityVerifier !== undefined
      && !isE2BRuntimeSdkIntegrityVerifier(options.sdkIntegrityVerifier)) {
      throw new TypeError(
        'sdkIntegrityVerifier must be created by createE2BRuntimeSdkIntegrityVerifier',
      );
    }
    if (!qualificationEligible && !cleanupProvenance && options.sdkIntegrityVerifier !== undefined) {
      throw new TypeError('sdkIntegrityVerifier is only valid with signed qualified evidence');
    }
    if (options.sdkProcessOptions !== undefined
      && (!(qualificationEligible || cleanupProvenance) || options.sdkIntegrityVerifier !== undefined)) {
      throw new TypeError('sdkProcessOptions requires signed qualification provenance and cannot be combined with an injected verifier');
    }
    if (qualificationEligible && [
      options.SandboxClass,
      options.sdkLoader,
      options.sdkVersion,
      options.sdkVersionLoader,
    ].some((value) => value !== undefined)) {
      throw new TypeError(
        'Qualified E2B SDK loading cannot be injected; the runtime integrity verifier must load the exact signed package tree',
      );
    }
    if (!offlineConformance && [
      options.SandboxClass,
      options.sdkLoader,
      options.sdkVersion,
      options.sdkVersionLoader,
    ].some((value) => value !== undefined)) {
      throw new TypeError(
        'Injected E2B provider paths require offlineConformance=true',
      );
    }
    this.configured = configured;
    this.qualificationEvidence = qualificationEvidence;
    this.externalQualificationObservationVerifier =
      options.externalQualificationObservationVerifier ?? null;
    this.qualificationTrust = qualificationTrust;
    this.qualificationTrustVerifier = options.qualificationTrustVerifier ?? null;
    this.qualificationExpectedBindings = configured
      ? expectedBindings
      : Object.freeze({});
    this.qualificationEligible = qualificationEligible;
    this.qualified = E2B_LIVE_FORK_SOURCE_ENABLED && qualificationEligible;
    this.#qualificationState = Object.freeze({
      evidence: qualificationEvidence, trust: qualificationTrust,
      cleanupOnly: !qualificationCurrent,
      trustVerifier: options.qualificationTrustVerifier ?? null,
      observationVerifier: options.externalQualificationObservationVerifier ?? null,
      expectedBindings,
    });
    this.#qualificationExpiryObserved = !qualificationCurrent;
    this.#offlineConformance = offlineConformance;
    this.verifyAuthorityFreeSource = options.verifyAuthorityFreeSource;
    this.#SandboxClass = options.SandboxClass ?? null;
    this.#sdkLoader = options.sdkLoader ?? defaultSdkLoader;
    this.#sdkVersion = options.sdkVersion ?? null;
    this.#sdkVersionLoader = options.sdkVersionLoader ?? defaultSdkVersionLoader;
    this.#sdkVersionVerified = false;
    this.#sdkIntegrityVerifier = qualificationEligible || cleanupProvenance
      ? options.sdkIntegrityVerifier ?? null
      : null;
    this.#sdkIntegrityVerified = false;
    this.#sdkProcessBoundary = options.sdkProcessOptions === undefined
      ? null : createE2BRuntimeSdkProcessBoundary(options.sdkProcessOptions);
    if (this.#sdkProcessBoundary) {
      this.#sdkIntegrityVerifier = createE2BRuntimeSdkIntegrityVerifier({ processBoundary: this.#sdkProcessBoundary });
    }
    this.#managedCleanupBoundary = options.SandboxClass?.managedCleanup ?? null;
    this.clock = options.clock ?? (() => new Date());
    if (typeof this.clock !== 'function') throw new TypeError('clock must be a function');
    this.bootstrapCommand = requireFixedCommand(
      options.bootstrapCommand ?? DEFAULT_BOOTSTRAP_COMMAND,
      'bootstrapCommand',
    );
    this.runnerCommand = requireFixedCommand(
      options.runnerCommand ?? DEFAULT_RUNNER_COMMAND,
      'runnerCommand',
    );
    this.trustedBootstrapCommandHash = sha256Ref(this.bootstrapCommand);
    this.trustedRunnerCommandHash = sha256Ref(this.runnerCommand);
    this.trustedBootstrapArtifactHash = requireSha256Ref(
      options.trustedBootstrapArtifactHash,
      'trustedBootstrapArtifactHash',
    );
    this.trustedRunnerArtifactHash = requireSha256Ref(
      options.trustedRunnerArtifactHash,
      'trustedRunnerArtifactHash',
    );
    this.cleanTemplateId = configured
      ? requireOpaqueRef(options.cleanTemplateId, 'cleanTemplateId', { maxLength: 500 })
      : null;
    this.cleanTemplateHash = configured
      ? requireSha256Ref(options.cleanTemplateHash, 'cleanTemplateHash')
      : null;
    this.cleanTemplateProvenanceHash = configured
      ? requireSha256Ref(templateProvenanceCandidate, 'cleanTemplateProvenanceHash')
      : null;
    this.birthAttestationTimeoutMs = boundedInteger(
      options.birthAttestationTimeoutMs ?? DEFAULT_BIRTH_ATTESTATION_TIMEOUT_MS,
      'birthAttestationTimeoutMs',
      { min: 50, max: E2B_BIRTH_MAX_VALIDITY_MS },
    );
    this.workspaceExportDirectory = configured
      ? path.resolve(requireString(options.workspaceExportDirectory, 'workspaceExportDirectory'))
      : null;
    this.maxFiles = boundedInteger(options.maxFiles ?? 2_000, 'maxFiles', {
      min: 1,
      max: 100_000,
    });
    this.maxBytes = boundedInteger(options.maxBytes ?? SDK_PROCESS_WRITE_LIMIT_BYTES, 'maxBytes', {
      min: 1,
      max: 1024 * 1024 * 1024,
    });
    this.cleanupJournal = configured
      ? new E2BCleanupJournal({
          directory: options.cleanupJournalDirectory,
          clock: this.clock,
        })
      : null;
    this.#cleanupPolicy = Object.freeze({
      providerId: this.id, templateId: this.cleanTemplateId,
      templateIdHash: configured ? sha256Ref(this.cleanTemplateId) : null,
      exportRoot: this.workspaceExportDirectory,
    });
    this.savepoints = new Map();
    this.forks = new Map();
    this.ownedRecordIds = new Set();
    this.reconciliationEligibleRecordIds = new Set();
    this.initialization = null;
    this.initialized = false;
  }

  async closeSdkProcess() {
    if (this.#sdkProcessBoundary) return this.#sdkProcessBoundary.close();
    return Object.freeze({ sdk_process_terminated: true, sdk_process_tree_cleanup_verified: false,
      provider_cleanup_verified: false, provider_outcome: 'unknown' });
  }

  sdkProcessMetrics() {
    return this.#sdkProcessBoundary?.metrics() ?? null;
  }

  #requireConfigured(operation) {
    if (!this.configured) throw secureSnapshotProfileUnavailable(operation);
  }

  #requireForkRuntimeEnabled(operation) {
    if (!E2B_LIVE_FORK_SOURCE_ENABLED && !this.#offlineConformance) {
      throw liveForkDisabledUntrustedWatcher(operation);
    }
  }

  #revalidateQualificationTrust() {
    const pinned = this.#qualificationState;
    if (!pinned.evidence) return null;
    if (pinned.cleanupOnly || this.#qualificationExpiryObserved) {
      throw new Error('E2B adapter constructed from expired evidence is cleanup-only; new effects require a new currently qualified adapter');
    }
    let evidence;
    let trust;
    try {
      evidence = validateE2BQualificationEvidence(
        pinned.evidence, pinned.expectedBindings, pinned.observationVerifier,
      );
      trust = verifyE2BQualificationTrust(
        evidence, pinned.trust, pinned.trustVerifier, pinned.expectedBindings, pinned.observationVerifier,
      );
    } catch (error) {
      if (error?.code === 'E2B_QUALIFICATION_OBSERVATION_EXPIRED') {
        this.#qualificationExpiryObserved = true;
        this.qualificationEligible = false;
        this.qualified = false;
      }
      throw error;
    }
    if (evidence.status !== 'verified' || !trust) {
      throw new Error('E2B qualification evidence and trust are no longer valid');
    }
    this.qualificationEvidence = evidence;
    this.qualificationTrust = trust;
    return Object.freeze({ evidence, trust });
  }

  #revalidateCleanupProvenance() {
    const pinned = this.#qualificationState;
    if (!pinned.evidence) return null;
    if (!pinned.cleanupOnly && !this.#qualificationExpiryObserved) {
      try {
        this.#revalidateQualificationTrust();
      } catch (error) {
        if (error?.code !== 'E2B_QUALIFICATION_OBSERVATION_EXPIRED') throw error;
        // Cleanup may be the first operation to observe expiry. The current
        // verifier latches it before historical provenance permits recovery.
      }
    }
    return verifyE2BCleanupQualificationProvenance(
      pinned.evidence, pinned.trust, pinned.trustVerifier,
      pinned.expectedBindings, pinned.observationVerifier,
    );
  }

  #assertCleanupRecordBinding(record, managedBinding = null) {
    if (record.provider_id !== this.#cleanupPolicy.providerId
      || !safeEqual(record.template_id_hash, this.#cleanupPolicy.templateIdHash)) {
      const error = new Error('E2B cleanup journal provider/template binding mismatch');
      error.code = 'E2B_CLEANUP_RECORD_BINDING_MISMATCH';
      throw error;
    }
    if (record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v2'
      || record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3') {
      if (record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3' && !managedBinding) {
        const error = new Error('Restorable managed E2B cleanup requires its exact current resource binding');
        error.code = 'E2B_MANAGED_RESOURCE_BINDING_MISMATCH';
        throw error;
      }
      if (!managedBinding && !this.#managedResourceBindingRequired
        && !this.#managedRecordIds.has(record.record_id)) {
        const error = new Error('Legacy E2B adapter cannot reconcile managed cleanup records');
        error.code = 'E2B_MANAGED_RESOURCE_BINDING_MISMATCH';
        throw error;
      }
      if (managedBinding) assertSameManagedBinding(record.managed_binding, managedBinding);
    } else if (managedBinding || this.#managedResourceBindingRequired) {
      const error = new Error('E2B managed resource requires a managed cleanup journal binding');
      error.code = 'E2B_MANAGED_RESOURCE_BINDING_MISMATCH';
      throw error;
    }
  }

  #assertCleanupSandboxBinding(info, record, sandboxId) {
    this.#assertCleanupRecordBinding(record, record.managed_binding ?? null);
    if ((info?.sandboxId ?? info?.sandboxID) !== sandboxId
      || (info?.templateId ?? info?.templateID) !== this.#cleanupPolicy.templateId
      || info?.metadata?.['agoragentic.risk_fork.profile'] !== (record.managed_binding
        ? MANAGED_PROFILE_METADATA_SCHEMA : PROFILE_METADATA_SCHEMA)
      || info?.metadata?.['agoragentic.risk_fork.cleanup_ref'] !== record.cleanup_ref
      || !safeEqual(sha256Ref(info.metadata), record.metadata_hash)
      || (record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3'
        && (!record.sandbox_metadata
          || !safeEqual(sha256Ref(info.metadata), sha256Ref(record.sandbox_metadata))))) {
      const error = new Error('E2B cleanup sandbox identity/metadata binding mismatch');
      error.code = 'E2B_CLEANUP_SANDBOX_BINDING_MISMATCH';
      throw error;
    }
  }

  #isTrustedPreEntryNonallocationOutcome(error, Sandbox) {
    // Only the host-owned process module can mint this branded outcome. The
    // public error code remains intentionally insufficient: an injected
    // offline fixture or provider error carrying the same string is still
    // ambiguous and follows the poison path below.
    return isE2BRuntimeSdkProcessSandboxClass(Sandbox)
      && isE2BRuntimeSdkProcessPreEntryFailure(error, Sandbox);
  }

  async #sandboxClass(operation = 'providerIo') {
    // Offline conformance uses an injected simulator and cannot carry signed
    // qualification. Preserve that Node 20 core/demo surface; every actual
    // SDK load still checks the runtime independently in its own boundary.
    if (!this.#offlineConformance) assertE2BNodeRuntime();
    // This is the last-line fence for every SDK/provider path, including
    // restart reconciliation reached indirectly from createSavepoint(). An
    // injected class is reachable only through the explicit mock-only seam.
    this.#requireForkRuntimeEnabled(operation);
    if (this.#qualificationState.evidence && !this.#sdkIntegrityVerified) {
      if (!isE2BRuntimeSdkProcessIntegrityVerifier(this.#sdkIntegrityVerifier)) {
        throw new Error('Qualified and historical-cleanup E2B SDK effects require a host-owned fresh process verifier');
      }
      const verified = await loadVerifiedE2BRuntimeSdk(
        this.#qualificationState.evidence.sdk,
        this.#sdkIntegrityVerifier,
      );
      this.#SandboxClass = normalizeSandboxClass(verified.module);
      this.#managedCleanupBoundary = verified.module?.managedCleanup ?? null;
      this.#sdkVersion = verified.version;
      this.#sdkVersionVerified = true;
      this.#sdkIntegrityVerified = true;
    }
    if (!this.#sdkVersionVerified && (!this.#SandboxClass || this.qualificationEligible)) {
      const version = this.#sdkVersion ?? await this.#sdkVersionLoader();
      if (version !== '2.64.0') {
        throw new Error(`E2B clean-template profile requires exact e2b@2.64.0; observed ${String(version)}`);
      }
      this.#sdkVersionVerified = true;
    }
    if (!this.#SandboxClass) {
      this.#SandboxClass = normalizeSandboxClass(await this.#sdkLoader());
    }
    for (const method of ['create', 'getInfo', 'list', 'kill']) {
      if (typeof this.#SandboxClass[method] !== 'function') {
        throw new TypeError(`E2B Sandbox.${method} is required by the clean-template profile`);
      }
    }
    return this.#SandboxClass;
  }

  async #initialize(managedBinding = null) {
    if (this.#managedResourceBindingRequired && !managedBinding) {
      throw new TypeError('managed E2B resource context is required');
    }
    if (this.initialized && !managedBinding && !this.#managedResourceBindingRequired) return;
    if (this.initialization) {
      await this.initialization;
      return this.#initialize(managedBinding);
    }
    this.initialization = (async () => {
      await this.cleanupJournal.initialize();
      // Creation/execution authority is not cleanup authority. Managed calls
      // may initialize the journal store, but cannot auto-reconcile pending
      // provider or export obligations under their unrelated method capability.
      if (managedBinding) {
        const pending = await this.cleanupJournal.listPending();
        const unresolved = [];
        for (const record of pending) {
          if (!record.managed_binding || !this.#managedRecordIds.has(record.record_id)) {
            unresolved.push(record.record_id);
            continue;
          }
          try {
            assertSameManagedBinding(record.managed_binding, managedBinding);
          } catch {
            unresolved.push(record.record_id);
          }
        }
        if (unresolved.length > 0) throw reconciliationRequired(unresolved);
        return;
      }
      const result = await this.#reconcilePendingCleanup({ excludeOwned: true });
      if (result.unresolved.length > 0) throw reconciliationRequired(result.unresolved);
      this.initialized = true;
    })();
    try {
      await this.initialization;
    } finally {
      this.initialization = null;
    }
  }

  #savepointRecord(ref, allowCleanupOnly = false) {
    const record = this.savepoints.get(ref)
      ?? (allowCleanupOnly ? this.#cleanupOnlyRecords.get(`savepoint:${ref}`) : null);
    if (!record) throw new Error(`Unknown E2B clean-template savepoint: ${ref}`);
    if (this.#managedResourceRefs.has(`savepoint:${ref}`)
      && !this.#managedResourceObjects.has(record)) {
      throw new Error('Managed E2B savepoint record identity was substituted');
    }
    return record;
  }

  #assertRecordContext(record, context, operation) {
    const binding = context === undefined || context === null
      ? null : normalizeManagedResourceContext(context);
    if (this.#managedResourceBindingRequired && !binding) {
      throw new TypeError(`managed E2B resource context is required for ${operation}`);
    }
    const savedState = this.#managedResourceBindings.get(record) ?? null;
    if (savedState && (record.ref !== savedState.ref
      || record.record_id !== savedState.record_id
      || record.cleanup_ref !== savedState.cleanup_ref
      || (savedState.export_id !== null
        && record.export_record?.export_id !== savedState.export_id)
      || (savedState.sandbox_id !== null && record.sandbox_id !== savedState.sandbox_id)
      || (savedState.metadata_hash !== null && record.metadata !== undefined
        && !safeEqual(sha256Ref(record.metadata), savedState.metadata_hash))
      || (record.managed_binding && !safeEqual(
        sha256Ref(record.managed_binding), sha256Ref(savedState.binding),
      )))) {
      const error = new Error(`Managed E2B ${operation} record identity was substituted`);
      error.code = 'E2B_MANAGED_RESOURCE_BINDING_MISMATCH';
      throw error;
    }
    const savedBinding = savedState?.binding ?? record.managed_binding ?? null;
    if (savedBinding || binding) assertSameManagedBinding(savedBinding, binding);
    return savedBinding;
  }

  #registerManagedResource(ref, kind, record, binding) {
    if (!binding) return;
    this.#managedResourceObjects.add(record);
    this.#managedResourceBindings.set(record, Object.freeze({
      binding,
      ref,
      kind,
      record_id: record.record_id,
      cleanup_ref: record.cleanup_ref,
      export_id: record.export_record?.export_id ?? null,
      sandbox_id: record.sandbox_id ?? null,
      metadata_hash: record.metadata ? sha256Ref(record.metadata) : null,
    }));
    this.#managedResourceRefs.add(`${kind}:${ref}`);
  }

  #updateManagedResourceMetadataHash(record, metadataHash) {
    const savedState = this.#managedResourceBindings.get(record);
    if (!savedState) return;
    this.#managedResourceBindings.set(record, Object.freeze({
      ...savedState,
      metadata_hash: metadataHash,
    }));
  }

  #managedCleanupExpectation(record, metadataHash = undefined, sandboxId = undefined) {
    const savedState = this.#managedResourceBindings.get(record);
    if (!savedState) return null;
    return {
      record_id: savedState.record_id,
      cleanup_ref: savedState.cleanup_ref,
      export_id: savedState.export_id,
      managed_binding: savedState.binding,
      metadata_hash: metadataHash ?? savedState.metadata_hash,
      sandbox_id: sandboxId ?? savedState.sandbox_id,
    };
  }

  #managedCleanupScope(record, knownSandboxIds = []) {
    const observedSdkHash = isE2BRuntimeSdkProcessSandboxClass(this.#SandboxClass)
      ? getE2BRuntimeSdkProcessSandboxIntegrityHash(this.#SandboxClass) : null;
    const selectedSdkHash = this.#qualificationState.evidence?.sdk?.integrity_hash;
    const sdkHash = selectedSdkHash ?? observedSdkHash
      ?? (this.#offlineConformance
        ? sha256Ref('risk-fork/offline-conformance-no-sdk-integrity') : null);
    if (selectedSdkHash && observedSdkHash && selectedSdkHash !== observedSdkHash) {
      throw new Error('Managed cleanup SDK process pin differs from selected qualification evidence');
    }
    if (!sdkHash) throw new Error('Managed SDK cleanup requires an observed exact process SDK hash');
    return deepFreeze({
      schema: 'agoragentic.risk-fork.e2b-managed-cleanup-scope.v1',
      resource_ref: record.ref ?? record.managed_binding?.provider_recovery_key,
      template_id: this.cleanTemplateId,
      metadata: cloneJson(record.metadata ?? record.sandbox_metadata),
      sdk_integrity_hash: sdkHash,
      known_sandbox_ids: [...new Set(knownSandboxIds)].sort(),
    });
  }

  #managedExecutionScope(Sandbox, method, resourceRef, metadata, knownSandboxIds = []) {
    if (!isE2BRuntimeSdkProcessSandboxClass(Sandbox)) return null;
    const observedSdkHash = getE2BRuntimeSdkProcessSandboxIntegrityHash(Sandbox);
    const selectedSdkHash = this.#qualificationState.evidence?.sdk?.integrity_hash;
    const sdkIntegrityHash = selectedSdkHash ?? observedSdkHash;
    if (selectedSdkHash && observedSdkHash && selectedSdkHash !== observedSdkHash) {
      throw new Error('Managed SDK effect pin differs from selected qualification evidence');
    }
    if (typeof sdkIntegrityHash !== 'string') {
      throw new Error('Managed SDK effects require the selected exact SDK integrity pin');
    }
    return deepFreeze({
      schema: 'agoragentic.risk-fork.e2b-managed-effect-scope.v1',
      method,
      resource_ref: requireOpaqueRef(resourceRef, 'managed effect resource reference'),
      template_id: this.cleanTemplateId,
      metadata: cloneJson(metadata),
      sdk_integrity_hash: sdkIntegrityHash,
      known_sandbox_ids: [...new Set(knownSandboxIds)].sort(),
    });
  }

  #managedExecutionOptions(Sandbox, authority, binding, method, resourceRef, metadata, knownSandboxIds = []) {
    const scope = this.#managedExecutionScope(
      Sandbox, method, resourceRef, metadata, knownSandboxIds,
    );
    return scope ? Object.freeze({ authority, binding, scope }) : null;
  }

  async #managedProviderEffect(Sandbox, context, operation, dispatch) {
    if (!context) return dispatch(null);
    const {
      authority, binding, method, resourceRef, metadata, knownSandboxIds = [],
    } = context;
    if (!isManagedEffectAuthority(authority)) {
      throw new Error('Managed E2B creation/execution requires a worker-issued effect authority');
    }
    const target = requireOpaqueRef(resourceRef, 'managed effect resource reference');
    assertManagedEffectAuthorityScope(authority, binding, method, target);
    const assertCurrent = await this.#authorizeManagedEffect(
      authority, operation, { ref: target, managed_binding: binding }, target,
    );
    assertCurrent();
    const options = this.#managedExecutionOptions(
      Sandbox, authority, binding, method, target, metadata, knownSandboxIds,
    );
    return dispatch(options);
  }

  #managedSandboxFacade(Sandbox, sandbox, context) {
    if (!context) return sandbox;
    const withCurrentId = (current) => ({ ...current,
      knownSandboxIds: [requireString(sandbox.sandboxId, 'E2B child sandbox id', { maxLength: 500 })],
    });
    const dispatch = (operation, callback, suppliedContext = null) => (
      this.#managedProviderEffect(Sandbox, withCurrentId(suppliedContext ?? context), operation, callback)
    );
    return Object.freeze({
      sandboxId: sandbox.sandboxId,
      files: Object.freeze({
        write: (target, content, suppliedContext = null) => dispatch(
          'e2b.sandbox.write', (options) => sandbox.files.write(target, content, options), suppliedContext,
        ),
        read: (target, readOptions = {}, suppliedContext = null) => dispatch(
          'e2b.sandbox.read', (options) => sandbox.files.read(target, readOptions, options), suppliedContext,
        ),
        remove: (target, suppliedContext = null) => dispatch(
          'e2b.sandbox.file_remove', (options) => sandbox.files.remove(target, options), suppliedContext,
        ),
      }),
      commands: Object.freeze({
        run: (command, commandOptions = {}, suppliedContext = null) => dispatch(
          'e2b.sandbox.command_run',
          (options) => sandbox.commands.run(command, commandOptions, options), suppliedContext,
        ),
      }),
      setTimeout: (timeoutMs, requestOptions = {}, suppliedContext = null) => dispatch(
        'e2b.sandbox.set_timeout',
        (options) => sandbox.setTimeout(timeoutMs, requestOptions, options), suppliedContext,
      ),
    });
  }

  async #authorizeManagedEffect(authority, operation, record, target = record?.ref) {
    if (!isManagedEffectAuthority(authority)) {
      if (this.#offlineConformance) return () => {};
      throw new Error('Managed E2B cleanup requires a live worker-issued effect fence');
    }
    const binding = record?.binding ?? null;
    if (binding) assertManagedEffectAuthorityBinding(authority, binding);
    const request = { operation, target };
    await authorizeManagedEffect(authority, request);
    assertManagedEffectAuthorityCurrent(authority, request);
    return () => assertManagedEffectAuthorityCurrent(authority, request);
  }

  async #managedGetInfo(Sandbox, record, sandboxId, authority) {
    const scope = this.#managedCleanupScope(record, [sandboxId]);
    if (typeof this.#managedCleanupBoundary?.getInfo === 'function') {
      return this.#managedCleanupBoundary.getInfo({ sandboxId, scope, authority });
    }
    const assertCurrent = await this.#authorizeManagedEffect(authority, 'e2b.sandbox.observe', {
      ref: record.ref,
    });
    assertCurrent();
    return Sandbox.getInfo(sandboxId);
  }

  async #managedListExact(Sandbox, record, authority) {
    const scope = this.#managedCleanupScope(record, record.sandbox_id ? [record.sandbox_id] : []);
    if (typeof this.#managedCleanupBoundary?.listExact === 'function') {
      const result = await this.#managedCleanupBoundary.listExact({ scope, authority });
      if (!result || !Array.isArray(result.items) || result.items.length > 1_000) {
        throw new Error('Managed E2B cleanup listing is malformed');
      }
      return result.items;
    }
    const assertCurrent = await this.#authorizeManagedEffect(authority, 'e2b.sandbox.list', {
      ref: record.ref,
    });
    assertCurrent();
    const paginator = Sandbox.list({
      query: { state: ['running', 'paused'], metadata: cloneJson(record.metadata ?? record.sandbox_metadata) },
    });
    if (!paginator || typeof paginator.nextItems !== 'function' || typeof paginator.hasNext !== 'boolean') {
      throw new TypeError('E2B managed Sandbox.list must return a bounded paginator');
    }
    const matches = [];
    let pages = 0;
    try {
      while (paginator.hasNext) {
        if (++pages > MAX_LIST_PAGES) throw new Error('E2B managed sandbox listing exceeded the page bound');
        const assertCurrent = await this.#authorizeManagedEffect(authority, 'e2b.sandbox.list', {
          ref: record.ref,
        });
        assertCurrent();
        const items = await paginator.nextItems();
        if (!Array.isArray(items) || items.length > 1_000) throw new Error('E2B managed sandbox list page is invalid');
        for (const item of items) matches.push(item);
        if (typeof paginator.hasNext !== 'boolean') throw new TypeError('E2B managed paginator lost hasNext');
      }
    } finally { if (typeof paginator.close === 'function') await paginator.close(); }
    return matches;
  }

  async #managedKill(Sandbox, record, sandboxId, authority) {
    const scope = this.#managedCleanupScope(record, [sandboxId]);
    if (typeof this.#managedCleanupBoundary?.kill === 'function') {
      return this.#managedCleanupBoundary.kill({ sandboxId, scope, authority });
    }
    const assertCurrent = await this.#authorizeManagedEffect(authority, 'e2b.sandbox.kill', {
      ref: record.ref,
    });
    assertCurrent();
    return Sandbox.kill(sandboxId);
  }

  async #assertManagedRecordJournal(record, managedBinding, operation) {
    if (!record.managed_binding && !managedBinding) return null;
    const savedState = this.#managedResourceBindings.get(record) ?? null;
    const persisted = await this.cleanupJournal.get(record.record_id);
    this.#assertCleanupRecordBinding(
      persisted, managedBinding ?? savedState?.binding ?? record.managed_binding,
    );
    if (persisted.cleanup_ref !== (savedState?.cleanup_ref ?? record.cleanup_ref)
      || ((savedState?.export_id ?? record.export_record?.export_id)
        && persisted.export_id !== (savedState?.export_id ?? record.export_record?.export_id))
      || ((savedState?.sandbox_id ?? record.sandbox_id)
        && persisted.sandbox_id !== null
        && persisted.sandbox_id !== (savedState?.sandbox_id ?? record.sandbox_id))
      || ((savedState?.metadata_hash ?? (record.metadata ? sha256Ref(record.metadata) : null))
        && !safeEqual(persisted.metadata_hash,
          savedState?.metadata_hash ?? sha256Ref(record.metadata)))) {
      const error = new Error(`E2B ${operation} journal identity differs from the in-memory resource`);
      error.code = 'E2B_CLEANUP_TARGET_BINDING_MISMATCH';
      throw error;
    }
    return persisted;
  }

  #forkRecord(ref, allowCleanupOnly = false) {
    const record = this.forks.get(ref)
      ?? (allowCleanupOnly ? this.#cleanupOnlyRecords.get(`fork:${ref}`) : null);
    if (!record) throw new Error(`Unknown E2B clean-template fork: ${ref}`);
    if (this.#managedResourceRefs.has(`fork:${ref}`)
      && !this.#managedResourceObjects.has(record)) {
      throw new Error('Managed E2B fork record identity was substituted');
    }
    return record;
  }

  async #armForkLease(record, requestedTimeoutMs, reason, managedContext = null) {
    if (!this.qualified) return null;
    this.#revalidateQualificationTrust();
    if (typeof record.sandbox?.setTimeout !== 'function') {
      throw new TypeError('Qualified E2B child must expose provider-enforced setTimeout');
    }
    const requestedAt = this.clock();
    const hardExpiresAtMs = Date.parse(record.expires_at);
    const hardRemainingMs = hardExpiresAtMs - requestedAt.getTime();
    if (hardRemainingMs <= 0) throw new Error('Cannot renew an expired E2B child lease');
    const timeoutMs = Math.min(
      boundedInteger(requestedTimeoutMs, 'E2B lease timeout', {
        min: 1,
        max: 24 * 60 * 60 * 1_000,
      }),
      hardRemainingMs,
    );
    try {
      await record.sandbox.setTimeout(timeoutMs, {}, managedContext);
      const Sandbox = await this.#sandboxClass();
      const info = managedContext
        ? await this.#managedProviderEffect(Sandbox, {
          ...managedContext, knownSandboxIds: [record.sandbox_id],
        }, 'e2b.sandbox.observe', (options) => Sandbox.getInfo(record.sandbox_id, {}, options))
        : await Sandbox.getInfo(record.sandbox_id);
      const observation = validateE2BSandboxInfo(info, {
        sandboxId: record.sandbox_id,
        templateId: this.cleanTemplateId,
        metadata: record.metadata,
        createdAtMs: Date.parse(record.created_at),
        hardExpiresAtMs,
        leaseRequestedAtMs: requestedAt.getTime(),
        leaseTimeoutMs: timeoutMs,
        field: `E2B ${reason} lease`,
      });
      record.lease_expires_at = observation.deadline;
      record.last_lease = {
        reason,
        requested_at: requestedAt.toISOString(),
        timeout_ms: timeoutMs,
        deadline: observation.deadline,
        observation_hash: observation.observation_hash,
      };
      return deepFreeze(cloneJson(record.last_lease));
    } catch (error) {
      this.#poisonAllocationUntilReconciled(record.record_id);
      await this.cleanupJournal.markSandboxUnknown(
        record.record_id,
        errorCode(error, 'E2B_LEASE_OUTCOME_UNKNOWN'),
        record.sandbox_id,
      ).catch(() => {});
      throw error;
    }
  }

  #poisonAllocationUntilReconciled(recordId) {
    this.reconciliationEligibleRecordIds.add(recordId);
  }

  async #clearAllocationPoisonIfFullyAbsent(recordId) {
    try {
      const current = await this.cleanupJournal.get(recordId);
      if (current.export_absence_verified && current.sandbox_absence_verified) {
        this.reconciliationEligibleRecordIds.delete(recordId);
        return true;
      }
    } catch {
      // A missing, corrupt, or unreadable cleanup record cannot prove that both
      // resources are absent. Keep the in-process allocation poison in place.
    }
    return false;
  }

  async #listByCleanupRef(Sandbox, record, { authority = null } = {}) {
    this.#assertCleanupRecordBinding(record, record.managed_binding ?? null);
    if (record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3') {
      if (!record.sandbox_metadata) throw new Error('Managed E2B cleanup metadata was not durably bound');
      const items = await this.#managedListExact(Sandbox, record, authority);
      const sandboxIds = [];
      for (const item of items) {
        const id = requireString(item?.sandboxId ?? item?.sandboxID, 'managed cleanup sandbox id', { maxLength: 500 });
        if (item?.templateId !== this.cleanTemplateId && item?.templateID !== this.cleanTemplateId) {
          throw new Error('Managed E2B cleanup listing returned a different template');
        }
        assertExactMetadata(item.metadata, record.sandbox_metadata, 'managed cleanup listing');
        sandboxIds.push(id);
      }
      const unique = [...new Set(sandboxIds)].sort();
      if (unique.length > 1) throw new Error('Managed E2B cleanup lookup is ambiguous for its exact journal row');
      return deepFreeze({ sandbox_ids: unique,
        observation_hash: sha256Ref({ resource_ref: record.cleanup_ref,
          metadata_hash: record.metadata_hash, sandbox_id_hashes: unique.map((id) => sha256Ref(id)) }) });
    }
    const managed = Boolean(record.managed_binding);
    const query = {
      state: ['running', 'paused'],
      metadata: {
        'agoragentic.risk_fork.profile': managed
          ? MANAGED_PROFILE_METADATA_SCHEMA : PROFILE_METADATA_SCHEMA,
        'agoragentic.risk_fork.cleanup_ref': record.cleanup_ref,
        ...(managed ? {
          'agoragentic.risk_fork.tenant_id_hash': record.managed_binding.tenant_id_hash,
          'agoragentic.risk_fork.invocation_ref_hash': record.managed_binding.invocation_ref_hash,
          'agoragentic.risk_fork.provider_binding_hash': record.managed_binding.provider_binding_hash,
          'agoragentic.risk_fork.provider_recovery_key': record.managed_binding.provider_recovery_key,
        } : {}),
      },
    };
    const paginator = Sandbox.list({ query });
    if (!paginator || typeof paginator.nextItems !== 'function'
      || typeof paginator.hasNext !== 'boolean') {
      throw new TypeError('E2B Sandbox.list must return a bounded paginator');
    }
    const matches = [];
    let pages = 0;
    try {
    while (paginator.hasNext === true) {
      pages += 1;
      if (pages > MAX_LIST_PAGES) throw new Error('E2B sandbox listing exceeded the page bound');
      const items = await paginator.nextItems();
      if (!Array.isArray(items)) throw new TypeError('E2B sandbox list page must be an array');
      for (const item of items) {
        const metadata = item?.metadata;
        const templateId = item?.templateId ?? item?.templateID;
        if (metadata?.['agoragentic.risk_fork.profile'] !== (managed
          ? MANAGED_PROFILE_METADATA_SCHEMA : PROFILE_METADATA_SCHEMA)
          || metadata?.['agoragentic.risk_fork.cleanup_ref'] !== record.cleanup_ref
          || (managed && (metadata?.['agoragentic.risk_fork.tenant_id_hash'] !== record.managed_binding.tenant_id_hash
            || metadata?.['agoragentic.risk_fork.invocation_ref_hash'] !== record.managed_binding.invocation_ref_hash
            || metadata?.['agoragentic.risk_fork.provider_binding_hash'] !== record.managed_binding.provider_binding_hash
            || metadata?.['agoragentic.risk_fork.provider_recovery_key'] !== record.managed_binding.provider_recovery_key))
          || !safeEqual(sha256Ref(metadata), record.metadata_hash)
          || templateId !== this.#cleanupPolicy.templateId) {
          throw new Error('E2B cleanup listing returned an item outside the exact metadata binding');
        }
        matches.push(requireString(
          item.sandboxId ?? item.sandboxID,
          'reconciled E2B sandbox id',
          { maxLength: 500 },
        ));
      }
      if (typeof paginator.hasNext !== 'boolean') {
        throw new TypeError('E2B sandbox paginator stopped reporting hasNext');
      }
    }
    } finally {
      // A process-backed paginator owns a bounded private cursor. Its release
      // is independent of the remote sandbox-absence observation below.
      if (typeof paginator.close === 'function') await paginator.close();
    }
    const sandboxIds = [...new Set(matches)].sort();
    if (managed && sandboxIds.length > 1) {
      throw new Error('Managed E2B cleanup lookup is ambiguous for the exact resource binding');
    }
    const observation = {
      query_hash: sha256Ref(query),
      metadata_hash: record.metadata_hash,
      template_id_hash: sha256Ref(this.cleanTemplateId),
      page_count: pages,
      sandbox_id_hashes: sandboxIds.map((sandboxId) => sha256Ref(sandboxId)),
    };
    return deepFreeze({
      sandbox_ids: sandboxIds,
      observation_hash: sha256Ref(observation),
    });
  }

  async #verifySandboxAbsent(Sandbox, recordId, sandboxId, expectedRecord = null, authority = null) {
    let record;
    try {
      record = await this.cleanupJournal.get(recordId);
      this.#assertCleanupRecordBinding(record,
        expectedRecord?.managed_binding ?? record.managed_binding ?? null);
      if (record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3') {
        record = { ...record,
          ref: expectedRecord?.ref ?? `e2b-sandbox:${sandboxId}`,
          metadata: record.sandbox_metadata };
      }
      if (expectedRecord && (record.cleanup_ref !== expectedRecord.cleanup_ref
        || (expectedRecord.metadata_hash !== undefined
          && !safeEqual(record.metadata_hash, expectedRecord.metadata_hash)))) {
        throw new Error('E2B absence record changed from the in-memory resource binding');
      }
      if (record.sandbox_id !== null && record.sandbox_id !== sandboxId) {
        throw new Error('E2B absence target differs from its persisted sandbox identity');
      }
    } catch {
      this.#poisonAllocationUntilReconciled(recordId);
      return { status: 'unknown', outcome: 'unknown', sandbox_id: sandboxId };
    }
    const getInfo = () => record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3'
      ? this.#managedGetInfo(Sandbox, {
        ref: `e2b-sandbox:${sandboxId}`,
        metadata: record.sandbox_metadata,
        sandbox_metadata: record.sandbox_metadata,
        managed_binding: record.managed_binding,
        schema: record.schema,
        sandbox_id: sandboxId,
        cleanup_ref: record.cleanup_ref,
      }, sandboxId, authority)
      : Sandbox.getInfo(sandboxId);
    try {
      const info = await getInfo();
      if (record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3') {
        this.#assertCleanupSandboxBinding(info, record, sandboxId);
      }
      this.#poisonAllocationUntilReconciled(recordId);
      await this.cleanupJournal.markSandboxUnknown(
        recordId,
        'RESOURCE_STILL_PRESENT',
        sandboxId,
      ).catch(() => {});
      return { status: 'failed', outcome: 'failure', sandbox_id: sandboxId };
    } catch (error) {
      if (!isSandboxNotFound(error)) {
        this.#poisonAllocationUntilReconciled(recordId);
        await this.cleanupJournal.markSandboxUnknown(
          recordId,
          errorCode(error, 'ABSENCE_CHECK_FAILED'),
          sandboxId,
        ).catch(() => {});
        return { status: 'unknown', outcome: 'unknown', sandbox_id: sandboxId };
      }
      let listing;
      try {
        listing = await this.#listByCleanupRef(Sandbox, record, { authority });
      } catch (listError) {
        this.#poisonAllocationUntilReconciled(recordId);
        await this.cleanupJournal.markSandboxUnknown(
          recordId,
          errorCode(listError, 'ABSENCE_LIST_BINDING_FAILED'),
          sandboxId,
        ).catch(() => {});
        return { status: 'unknown', outcome: 'unknown', sandbox_id: sandboxId };
      }
      if (listing.sandbox_ids.length !== 0) {
        this.#poisonAllocationUntilReconciled(recordId);
        await this.cleanupJournal.markSandboxUnknown(
          recordId,
          'RESOURCE_STILL_LISTED',
          sandboxId,
        ).catch(() => {});
        return { status: 'failed', outcome: 'failure', sandbox_id: sandboxId };
      }
      try {
        const info = await getInfo();
        if (record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3') {
          this.#assertCleanupSandboxBinding(info, record, sandboxId);
        }
        this.#poisonAllocationUntilReconciled(recordId);
        await this.cleanupJournal.markSandboxUnknown(
          recordId,
          'RESOURCE_REAPPEARED_DURING_ABSENCE_CHECK',
          sandboxId,
        ).catch(() => {});
        return { status: 'failed', outcome: 'failure', sandbox_id: sandboxId };
      } catch (secondError) {
        if (!isSandboxNotFound(secondError)) {
          this.#poisonAllocationUntilReconciled(recordId);
          await this.cleanupJournal.markSandboxUnknown(
            recordId,
            errorCode(secondError, 'SECOND_ABSENCE_CHECK_FAILED'),
            sandboxId,
          ).catch(() => {});
          return { status: 'unknown', outcome: 'unknown', sandbox_id: sandboxId,
            error_code: 'MANAGED_KILL_ALREADY_ATTEMPTED_OUTCOME_UNKNOWN' };
        }
      }
      try {
        const current = await this.cleanupJournal.get(recordId);
        this.#assertCleanupRecordBinding(current,
          expectedRecord?.managed_binding ?? current.managed_binding ?? null);
        if (current.cleanup_ref !== record.cleanup_ref || current.metadata_hash !== record.metadata_hash
          || current.sandbox_id !== null && current.sandbox_id !== sandboxId) {
          throw new Error('E2B absence binding changed during verification');
        }
        await this.cleanupJournal.markSandboxVerifiedAbsent(recordId, sandboxId);
      } catch {
        this.#poisonAllocationUntilReconciled(recordId);
        return { status: 'unknown', outcome: 'unknown', sandbox_id: sandboxId,
          error_code: errorCode(error, 'E2B_CLEANUP_TARGET_BINDING_MISMATCH') };
      }
      await this.#clearAllocationPoisonIfFullyAbsent(recordId);
      const evidence = {
        sandbox_id_hash: sha256Ref(sandboxId),
        absent: true,
        source: 'Sandbox.getInfo.not_found.list.empty.Sandbox.getInfo.not_found',
        cleanup_list_observation_hash: listing.observation_hash,
      };
      return {
        status: 'verified',
        outcome: 'success',
        sandbox_id: sandboxId,
        evidence_ref: `e2b-absence:${evidence.sandbox_id_hash.slice(7, 23)}`,
        evidence_hash: sha256Ref(evidence),
      };
    }
  }

  async #killBoundSandbox({ Sandbox, recordId, sandboxId, expectedRecord = null,
    discoveredSandboxIds = null, authority = null }) {
    this.#poisonAllocationUntilReconciled(recordId);
    try {
      const persisted = await this.cleanupJournal.get(recordId);
      this.#assertCleanupRecordBinding(persisted,
        expectedRecord?.managed_binding ?? persisted.managed_binding ?? null);
      const record = persisted.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3'
        ? { ...persisted, ref: expectedRecord?.ref ?? `e2b-sandbox:${sandboxId}`,
          metadata: persisted.sandbox_metadata }
        : persisted;
      const assertTarget = (current) => {
        this.#assertCleanupRecordBinding(current,
          expectedRecord?.managed_binding ?? current.managed_binding ?? null);
        const expected = expectedRecord ?? record;
        if (current.cleanup_ref !== expected.cleanup_ref
          || current.metadata_hash !== expected.metadata_hash
          || current.export_id !== expected.export_id
          || (discoveredSandboxIds
            ? !discoveredSandboxIds.includes(sandboxId)
              || current.sandbox_id !== null && !discoveredSandboxIds.includes(current.sandbox_id)
            : current.sandbox_id !== sandboxId && current.sandbox_id !== null
              || expected.sandbox_id !== null && expected.sandbox_id !== sandboxId)) {
          const error = new Error('E2B cleanup target changed from its persisted or exact-list binding');
          error.code = 'E2B_CLEANUP_TARGET_BINDING_MISMATCH';
          throw error;
        }
      };
      assertTarget(record);
      let info;
      try {
        info = record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3'
          ? await this.#managedGetInfo(Sandbox, record, sandboxId, authority)
          : await Sandbox.getInfo(sandboxId);
      } catch (error) {
        if (!isSandboxNotFound(error)) throw error;
        // A lookup reporting absence never authorizes a kill. Require the same
        // bounded list + second lookup proof as every other absence decision.
        return this.#verifySandboxAbsent(Sandbox, recordId, sandboxId, expectedRecord ?? record, authority);
      }
      this.#assertCleanupSandboxBinding(info, record, sandboxId);
      const current = await this.cleanupJournal.get(recordId);
      assertTarget(current);
      if (current.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3') {
        if (current.sandbox_kill_attempted) {
          await this.cleanupJournal.markSandboxUnknown(recordId,
            'MANAGED_KILL_ALREADY_ATTEMPTED_OUTCOME_UNKNOWN', sandboxId).catch(() => {});
          return { status: 'unknown', outcome: 'unknown', sandbox_id: sandboxId };
        }
        // The monotonic latch is durable before child dispatch. A restarted
        // process cannot replay kill after an ambiguous acknowledgement.
        await this.cleanupJournal.markSandboxKillAttempted(recordId, sandboxId);
        await this.#managedKill(Sandbox, record, sandboxId, authority);
      } else {
        // Preserve the original v1/v2 cleanup path byte-for-byte in behavior.
        await this.cleanupJournal.markSandboxCleanupRequested(recordId, sandboxId);
        await Sandbox.kill(sandboxId);
      }
    } catch (error) {
      this.#poisonAllocationUntilReconciled(recordId);
      if (['E2B_MANAGED_RESOURCE_BINDING_MISMATCH', 'E2B_CLEANUP_TARGET_BINDING_MISMATCH']
        .includes(error?.code)) {
        return { status: 'unknown', outcome: 'unknown', sandbox_id: sandboxId };
      }
      await this.cleanupJournal.markSandboxUnknown(
        recordId,
        errorCode(error, 'E2B_KILL_FAILED'),
      ).catch(() => {});
      return { status: 'unknown', outcome: 'unknown', sandbox_id: sandboxId,
        error_code: errorCode(error, 'E2B_KILL_FAILED') };
    }
    return { status: 'observed', outcome: 'success', sandbox_id: sandboxId };
  }

  async #destroyAndVerifySandbox(input) {
    const { Sandbox, recordId, sandboxId } = input;
    const requested = await this.#killBoundSandbox(input);
    if (requested.status !== 'observed') return requested;
    return this.#verifySandboxAbsent(Sandbox, recordId, sandboxId,
      input.expectedRecord ?? null, input.authority ?? null);
  }

  async #cleanupExportRecord(record, authority = null) {
    this.#poisonAllocationUntilReconciled(record.record_id);
    let bindingVerified = false;
    try {
      const persisted = await this.cleanupJournal.get(record.record_id);
      this.#assertCleanupRecordBinding(persisted, record.managed_binding ?? null);
      if (record.export_id !== persisted.export_id) {
        throw new Error('E2B cleanup export changed from its persisted binding');
      }
      if (record.cleanup_ref !== undefined && record.cleanup_ref !== persisted.cleanup_ref) {
        throw new Error('E2B cleanup export cleanup_ref changed from its persisted binding');
      }
      bindingVerified = true;
      await this.cleanupJournal.markExportCleanupRequested(record.record_id);
      await destroyImmutableWorkspaceExport({
        export_root: this.#cleanupPolicy.exportRoot,
        export_id: record.export_id,
        ...(authority ? { beforeEffect: async (operation) => {
          return this.#authorizeManagedEffect(authority, operation, {
            ref: `e2b-workspace-export:${record.export_id}`,
          });
        } } : {}),
      });
      const absent = await verifyImmutableWorkspaceExportDestroyed({
        export_root: this.#cleanupPolicy.exportRoot,
        export_id: record.export_id,
      });
      if (!absent) {
        this.#poisonAllocationUntilReconciled(record.record_id);
        await this.cleanupJournal.markExportUnknown(record.record_id, 'EXPORT_STILL_PRESENT');
        return false;
      }
      await this.cleanupJournal.markExportVerifiedAbsent(record.record_id);
      await this.#clearAllocationPoisonIfFullyAbsent(record.record_id);
      return true;
    } catch (error) {
      this.#poisonAllocationUntilReconciled(record.record_id);
      if (bindingVerified) {
        await this.cleanupJournal.markExportUnknown(
          record.record_id,
          errorCode(error, 'EXPORT_CLEANUP_FAILED'),
        ).catch(() => {});
      }
      return false;
    }
  }

  async #reconcilePendingCleanup({ excludeOwned, includeEligibleOwned = false, managedBinding = null }) {
    if (!managedBinding) {
      for (const recordId of [...this.reconciliationEligibleRecordIds]) {
      await this.#clearAllocationPoisonIfFullyAbsent(recordId);
      }
    }
    const allPending = await this.cleanupJournal.listPending();
    const outOfScope = managedBinding
      ? allPending.filter((record) => (
        !['agoragentic.risk-fork.e2b-cleanup-journal.v2', 'agoragentic.risk-fork.e2b-cleanup-journal.v3'].includes(record.schema)
        || !safeEqual(sha256Ref(record.managed_binding), sha256Ref(managedBinding))
        || (record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3'
          && !this.ownedRecordIds.has(record.record_id))
      ))
      : allPending.filter((record) => [
        'agoragentic.risk-fork.e2b-cleanup-journal.v2',
        'agoragentic.risk-fork.e2b-cleanup-journal.v3',
      ].includes(record.schema));
    if (outOfScope.length > 0) {
      return deepFreeze({ reconciled: [], unresolved: outOfScope.map((record) => record.record_id) });
    }
    if (managedBinding) {
      for (const record of allPending) this.#managedRecordIds.add(record.record_id);
    }
    const pending = allPending.filter((record) => (
      !excludeOwned
      || !this.ownedRecordIds.has(record.record_id)
      || (includeEligibleOwned && this.reconciliationEligibleRecordIds.has(record.record_id))
    ));
    if (pending.length === 0) return { reconciled: [], unresolved: [] };
    const reconciled = [];
    const unresolved = [];
    for (const initial of pending) {
      try {
        this.#assertCleanupRecordBinding(initial, managedBinding);
      } catch {
        this.#poisonAllocationUntilReconciled(initial.record_id);
        unresolved.push(initial.record_id);
        continue;
      }
      let exportOk = initial.export_absence_verified;
      if (!exportOk) exportOk = await this.#cleanupExportRecord(initial);
      let sandboxOk = initial.sandbox_absence_verified;
      if (!sandboxOk) {
        try {
          let sandboxIds = initial.sandbox_id ? [initial.sandbox_id] : [];
          if (sandboxIds.length === 0 && initial.sandbox_state === 'not_requested') {
            await this.cleanupJournal.markSandboxVerifiedAbsent(initial.record_id);
            sandboxOk = true;
          } else {
            // Local export-only obligations must not load an SDK or cross the
            // source-disabled provider fence. Provider cleanup stays bounded
            // to the existing offline fixture seam until separately qualified.
            const Sandbox = await this.#sandboxClass('reconcilePendingCleanup');
            if (sandboxIds.length === 0) {
              const listing = await this.#listByCleanupRef(Sandbox, initial);
              sandboxIds = listing.sandbox_ids;
            }
            if (sandboxIds.length === 0) {
              await this.cleanupJournal.markSandboxUnknown(
                initial.record_id,
                'ALLOCATION_OUTCOME_UNOBSERVED',
              );
              sandboxOk = false;
            } else {
              const outcomes = [];
              for (const sandboxId of sandboxIds) {
                outcomes.push(await this.#destroyAndVerifySandbox({
                  Sandbox,
                  recordId: initial.record_id,
                  sandboxId,
                  expectedRecord: initial,
                  discoveredSandboxIds: initial.sandbox_id ? null : sandboxIds,
                }));
              }
              sandboxOk = outcomes.every((outcome) => outcome.status === 'verified');
              if (sandboxOk && sandboxIds.length > 1) {
                await this.cleanupJournal.markSandboxVerifiedAbsent(
                  initial.record_id,
                  sandboxIds[0],
                );
              } else if (!sandboxOk) {
                const unresolvedOutcome = outcomes.find((outcome) => outcome.status !== 'verified');
                await this.cleanupJournal.markSandboxUnknown(
                  initial.record_id,
                  'ORPHAN_CLEANUP_INCOMPLETE',
                  unresolvedOutcome?.sandbox_id,
                );
              }
            }
          }
        } catch (error) {
          await this.cleanupJournal.markSandboxUnknown(
            initial.record_id,
            errorCode(error, 'RECONCILIATION_FAILED'),
            initial.sandbox_id ?? undefined,
          ).catch(() => {});
          sandboxOk = false;
        }
      }
      if (exportOk && sandboxOk) {
        reconciled.push(initial.record_id);
        await this.#clearAllocationPoisonIfFullyAbsent(initial.record_id);
      } else {
        this.#poisonAllocationUntilReconciled(initial.record_id);
        unresolved.push(initial.record_id);
      }
    }
    return deepFreeze({ reconciled, unresolved });
  }

  async reconcilePendingCleanup(context = undefined) {
    this.#requireConfigured('reconcilePendingCleanup');
    this.#revalidateCleanupProvenance();
    let managedBinding = context === undefined || context === null
      ? null : normalizeManagedResourceContext(context);
    if (this.#managedResourceBindingRequired && !managedBinding) {
      throw new TypeError('managed E2B resource context is required for reconciliation');
    }
    await this.cleanupJournal.initialize();
    return this.#reconcilePendingCleanup({
      excludeOwned: true,
      includeEligibleOwned: true,
      managedBinding,
    });
  }

  async lookupManagedResources(context, effectAuthority) {
    this.#requireConfigured('lookupManagedResources');
    this.#revalidateCleanupProvenance();
    const binding = normalizeManagedResourceContext(context);
    if (!isManagedEffectAuthority(effectAuthority)) {
      throw new Error('Managed recovery lookup requires a worker-issued read-only effect fence');
    }
    // Unlike listPending(), this path never initializes the journal directory
    // and never reconciles/cleans. Missing/corrupt storage is unknown.
    const all = await this.cleanupJournal.listAllExisting();
    const matchingLegacy = all.filter((record) => (
      record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v2'
      && safeEqual(sha256Ref(record.managed_binding), sha256Ref(binding))
    ));
    if (matchingLegacy.length > 0) {
      throw new Error('Legacy managed cleanup records are non-restorable; operator reconciliation is required');
    }
    const matching = all.filter((record) => (
      record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3'
      && record.provider_id === this.#cleanupPolicy.providerId
      && safeEqual(record.template_id_hash, this.#cleanupPolicy.templateIdHash)
      && safeEqual(sha256Ref(record.managed_binding), sha256Ref(binding))
    ));
    if (matching.length !== 1) {
      throw new Error(matching.length === 0
        ? 'No exact durable managed cleanup row; resource absence remains unknown'
        : 'Multiple durable managed cleanup rows are ambiguous');
    }
    const row = matching[0];
    {
      const savepoint = {
        ref: `e2b-workspace-export:${row.export_id}`,
        record_id: row.record_id,
        cleanup_ref: row.cleanup_ref,
        provider_id: row.provider_id,
        template_id_hash: row.template_id_hash,
        metadata_hash: row.metadata_hash,
        managed_binding: row.managed_binding,
        schema: row.schema,
        export_record: {
          export_id: row.export_id,
          manifest_hash: row.export_manifest_hash,
          workspace_digest: row.export_workspace_digest,
        },
        sandbox_id: row.sandbox_id,
        metadata: row.sandbox_metadata,
        sandbox_metadata: row.sandbox_metadata,
        destroyed: false,
        cleanup_only: true,
      };
      this.#registerManagedResource(savepoint.ref, 'savepoint', savepoint, binding);
      this.#cleanupOnlyRecords.set(`savepoint:${savepoint.ref}`, savepoint);
    }

    let forkRef = null;
    if (row.sandbox_state !== 'not_requested') {
      let sandboxId = row.sandbox_id;
      const lookupRecord = {
        ref: binding.provider_recovery_key,
        record_id: row.record_id,
        cleanup_ref: row.cleanup_ref,
        provider_id: row.provider_id,
        template_id_hash: row.template_id_hash,
        metadata_hash: row.metadata_hash,
        managed_binding: row.managed_binding,
        schema: row.schema,
        metadata: row.sandbox_metadata,
        sandbox_metadata: row.sandbox_metadata,
        sandbox_id: sandboxId,
      };
      const Sandbox = await this.#sandboxClass('lookupManagedResources');
      if (!row.sandbox_metadata) throw new Error('Managed allocation metadata is unavailable; resource state is unknown');
      if (sandboxId === null) {
        const listing = await this.#listByCleanupRef(Sandbox, lookupRecord, { authority: effectAuthority });
        if (listing.sandbox_ids.length !== 1) {
          throw new Error('Managed allocation lookup did not observe exactly one sandbox');
        }
        [sandboxId] = listing.sandbox_ids;
      }
      try {
        const info = await this.#managedGetInfo(Sandbox, lookupRecord, sandboxId, effectAuthority);
        this.#assertCleanupSandboxBinding(info, { ...row, managed_binding: row.managed_binding }, sandboxId);
      } catch (error) {
        if (!isSandboxNotFound(error)) throw error;
        // Not-found is not provider-absence proof. Return the exact cleanup
        // handle so the cleanup verifier can perform its independent sequence.
      }
      forkRef = `e2b-sandbox:${sandboxId}`;
      const exportRecord = {
        export_id: row.export_id,
        manifest_hash: row.export_manifest_hash,
        workspace_digest: row.export_workspace_digest,
      };
      const fork = {
        ref: forkRef,
        record_id: row.record_id,
        cleanup_ref: row.cleanup_ref,
        managed_binding: row.managed_binding,
        schema: row.schema,
        export_record: exportRecord,
        sandbox_id: sandboxId,
        metadata: row.sandbox_metadata,
        sandbox_metadata: row.sandbox_metadata,
        destroyed_verified: false,
        destruction_status: row.sandbox_kill_attempted
          ? 'kill_outcome_unknown' : 'not_requested',
        cleanup_only: true,
      };
      this.#registerManagedResource(forkRef, 'fork', fork, binding);
      this.#cleanupOnlyRecords.set(`fork:${forkRef}`, fork);
    }

    // These are cleanup-only identities even when a prior process persisted
    // verified absence. Recovery must re-run the owning worker's independent
    // cleanup verifier after a crash before its final control-plane write.
    const savepointRef = `e2b-workspace-export:${row.export_id}`;
    return deepFreeze({ savepoint_ref: savepointRef, fork_ref: forkRef });
  }

  async createSavepoint(input = {}, context = undefined, effectAuthority = null) {
    this.#requireConfigured('createSavepoint');
    this.#revalidateQualificationTrust();
    const managedBinding = context === undefined || context === null
      ? null : normalizeManagedResourceContext(context);
    const effectBinding = managedBinding ? stableManagedEffectBinding(context) : null;
    if (this.#managedResourceBindingRequired && !managedBinding) {
      throw new TypeError('managed E2B resource context is required');
    }
    if (managedBinding) {
      if (!isManagedEffectAuthority(effectAuthority)) {
        throw new Error('Managed E2B createSavepoint requires a worker-issued effect authority');
      }
      assertManagedEffectAuthorityScope(
        effectAuthority, effectBinding, 'createSavepoint', managedBinding.provider_recovery_key,
      );
      const assertCurrent = await this.#authorizeManagedEffect(
        effectAuthority, 'e2b.export.mkdir',
        { ref: managedBinding.provider_recovery_key, binding: effectBinding },
        managedBinding.provider_recovery_key,
      );
      assertCurrent();
    }
    assertAllowedKeys(input, ['capsule', 'source_workspace'], 'E2B createSavepoint input');
    verifySavepointCapsule(input.capsule, { now: this.clock() });
    await this.#initialize(managedBinding);
    const recordId = `e2b_cleanup_${randomUUID()}`;
    const cleanupRef = `e2b_cleanup_ref_${randomUUID()}`;
    const exportId = `e2b_export_${randomUUID()}`;
    const metadataCoreHash = sha256Ref({
      profile: managedBinding ? MANAGED_PROFILE_METADATA_SCHEMA : PROFILE_METADATA_SCHEMA,
      cleanup_ref: cleanupRef,
      capsule_hash: input.capsule.capsule_hash,
      template_hash: this.cleanTemplateHash,
      ...(managedBinding ? { managed_binding: managedBinding } : {}),
    });
    if (managedBinding) {
      const assertCurrent = await this.#authorizeManagedEffect(
        effectAuthority, 'e2b.export.mkdir',
        { ref: managedBinding.provider_recovery_key, binding: effectBinding },
        managedBinding.provider_recovery_key,
      );
      assertCurrent();
    }
    await this.cleanupJournal.createIntent({
      record_id: recordId,
      cleanup_ref: cleanupRef,
      provider_id: this.id,
      template_id_hash: sha256Ref(this.cleanTemplateId),
      metadata_hash: metadataCoreHash,
      export_id: exportId,
      ...(managedBinding ? { managed_binding: managedBinding } : {}),
    });
    if (managedBinding) this.#managedRecordIds.add(recordId);
    this.ownedRecordIds.add(recordId);
    let exportRecord;
    try {
      exportRecord = await createImmutableWorkspaceExport({
        source_workspace: input.source_workspace,
        export_root: this.workspaceExportDirectory,
        export_id: exportId,
        expected_workspace_digest: input.capsule.workspace.digest,
        max_files: this.maxFiles,
        max_bytes: this.maxBytes,
        ...(managedBinding ? { beforeMutation: async (operation) => (
          this.#authorizeManagedEffect(effectAuthority, operation,
            { ref: managedBinding.provider_recovery_key, binding: effectBinding },
            managedBinding.provider_recovery_key)
        ) } : {}),
      });
      if (managedBinding) assertManagedEffectAuthorityCurrent(effectAuthority, {
        operation: 'e2b.export.write', target: managedBinding.provider_recovery_key,
      });
      await this.cleanupJournal.markExportActive(recordId, {
        manifest_hash: exportRecord.manifest_hash,
        workspace_digest: exportRecord.workspace_digest,
      });
      const request = {
        schema: 'agoragentic.risk-fork.authority-free-source-request.v1',
        provider: this.id,
        cleanup_ref: cleanupRef,
        capsule_hash: input.capsule.capsule_hash,
        workspace_digest: exportRecord.workspace_digest,
        workspace_manifest_hash: exportRecord.manifest_hash,
        file_count: exportRecord.file_count,
        total_bytes: exportRecord.total_bytes,
        files: cloneJson(exportRecord.files),
        clean_template_id_hash: sha256Ref(this.cleanTemplateId),
        clean_template_evidence_hash: this.cleanTemplateHash,
        trusted_bootstrap_command_hash: this.trustedBootstrapCommandHash,
        trusted_runner_command_hash: this.trustedRunnerCommandHash,
        trusted_bootstrap_artifact_hash: this.trustedBootstrapArtifactHash,
        trusted_runner_artifact_hash: this.trustedRunnerArtifactHash,
        request_hash: null,
      };
      request.request_hash = sha256Ref({ ...request, request_hash: null });
      const attestation = validateSourceAttestation(
        await this.verifyAuthorityFreeSource(deepFreeze(cloneJson(request)), {
          export_directory: exportRecord.export_directory,
        }),
        request,
        {
          trustedBootstrapArtifactHash: this.trustedBootstrapArtifactHash,
          trustedRunnerArtifactHash: this.trustedRunnerArtifactHash,
        },
      );
      if (managedBinding) assertManagedEffectAuthorityCurrent(effectAuthority, {
        operation: 'e2b.export.write', target: managedBinding.provider_recovery_key,
      });
      const ref = exportRecord.export_ref;
      const record = {
        ref,
        schema: managedBinding
          ? 'agoragentic.risk-fork.e2b-cleanup-journal.v3'
          : 'agoragentic.risk-fork.e2b-cleanup-journal.v1',
        record_id: recordId,
        cleanup_ref: cleanupRef,
        managed_binding: managedBinding,
        capsule_hash: input.capsule.capsule_hash,
        parent_state_hash: input.capsule.parent.state_hash,
        mcp_phase: input.capsule.proposed_interaction.mcp_method,
        mcp_server_ref: input.capsule.proposed_interaction.mcp_server_ref,
        tool_name: input.capsule.proposed_interaction.tool_name,
        effective_arguments_hash:
          input.capsule.proposed_interaction.effective_arguments_hash,
        authorized_result_schema_hash: input.capsule.authorized_result_schema_hash,
        export_record: exportRecord,
        attestation,
        created_at: this.clock().toISOString(),
        destroyed: false,
        fork_ref: null,
        allocation_attempted: false,
      };
      this.#registerManagedResource(ref, 'savepoint', record, managedBinding);
      this.savepoints.set(ref, record);
      const savepointHash = sha256Ref({
        export_ref: ref,
        capsule_hash: record.capsule_hash,
        workspace_digest: exportRecord.workspace_digest,
        workspace_manifest_hash: exportRecord.manifest_hash,
        authority_attestation_hash: attestation.attestation_hash,
      });
      return deepFreeze({
        savepoint_ref: ref,
        savepoint_hash: savepointHash,
        workspace_digest: exportRecord.workspace_digest,
        runtime_snapshot: {
          mode: 'filesystem',
          memory_included: false,
          process_state_included: false,
          authority_included: false,
          provider_snapshot_created: false,
        },
        source_authority_status: 'verified_external_attestation',
        snapshot_integrity_status: 'verified_immutable_local_export',
        evidence_status: 'verified_offline_profile',
      });
    } catch (error) {
      if (managedBinding) {
        this.#poisonAllocationUntilReconciled(recordId);
        await this.cleanupJournal.markExportUnknown(
          recordId, errorCode(error, 'MANAGED_EXPORT_CREATION_UNKNOWN'),
        ).catch(() => {});
      } else {
        await this.#cleanupExportRecord({
          record_id: recordId, export_id: exportId, managed_binding: null,
        });
        await this.cleanupJournal.markSandboxVerifiedAbsent(recordId).catch(() => {});
        await this.#clearAllocationPoisonIfFullyAbsent(recordId);
      }
      throw error;
    }
  }

  async createFork(input = {}, context = undefined, effectAuthority = null) {
    this.#requireConfigured('createFork');
    this.#requireForkRuntimeEnabled('createFork');
    this.#revalidateQualificationTrust();
    let managedBinding = context === undefined || context === null
      ? null : normalizeManagedResourceContext(context);
    const effectBinding = managedBinding ? stableManagedEffectBinding(context) : null;
    if (this.#managedResourceBindingRequired && !managedBinding) {
      throw new TypeError('managed E2B resource context is required');
    }
    assertAllowedKeys(
      input,
      ['savepoint_ref', 'fork_identity', 'network_policy', 'ttl_ms', 'idle_ttl_ms'],
      'E2B createFork input',
    );
    let savepoint;
    if (managedBinding || this.#managedResourceBindingRequired) {
      savepoint = this.#savepointRecord(requireString(input.savepoint_ref, 'savepoint_ref'));
      managedBinding = this.#assertRecordContext(savepoint, context, 'createFork');
      if (!isManagedEffectAuthority(effectAuthority)) {
        throw new Error('Managed E2B createFork requires a worker-issued effect authority');
      }
      assertManagedEffectAuthorityScope(
        effectAuthority, effectBinding, 'createFork', input.savepoint_ref,
      );
      const assertCurrent = await this.#authorizeManagedEffect(
        effectAuthority, 'e2b.sandbox.create',
        { ref: input.savepoint_ref, binding: effectBinding }, input.savepoint_ref,
      );
      assertCurrent();
      await this.#initialize(managedBinding);
    } else {
      await this.#initialize();
      savepoint = this.#savepointRecord(requireString(input.savepoint_ref, 'savepoint_ref'));
      managedBinding = this.#assertRecordContext(savepoint, context, 'createFork');
    }
    if (savepoint.destroyed) throw new Error('Cannot fork a destroyed E2B workspace export');
    if (savepoint.fork_ref) throw new Error('An E2B workspace export is one-use for child allocation');
    if (savepoint.allocation_attempted) {
      const error = new Error(
        'E2B allocation was already attempted; the one-use Savepoint is poisoned and cannot be retried',
      );
      error.code = 'E2B_ONE_USE_SAVEPOINT_ALLOCATION_ALREADY_ATTEMPTED';
      throw error;
    }
    if (this.reconciliationEligibleRecordIds.size > 0) {
      throw reconciliationRequired([...this.reconciliationEligibleRecordIds].sort());
    }
    assertFreshForkIdentity(input.fork_identity);
    const policy = networkPolicy(input.network_policy);
    if (policy.mode !== 'blocked') {
      throw new Error('E2B clean-template profile only admits a fully blocked egress policy');
    }
    const ttlMs = boundedInteger(input.ttl_ms ?? 5 * 60 * 1000, 'ttl_ms', {
      min: 1_000,
      max: 24 * 60 * 60 * 1000,
    });
    if (!this.qualified && input.idle_ttl_ms !== undefined) {
      throw new Error('E2B clean-template profile has no qualified provider-enforced idle TTL');
    }
    const idleTtlMs = this.qualified
      ? boundedInteger(
          input.idle_ttl_ms ?? Math.min(ttlMs, 60_000),
          'idle_ttl_ms',
          { min: 1_000, max: ttlMs },
        )
      : null;
    const metadata = exactMetadata(managedBinding
      ? { ...savepoint, managed_binding: managedBinding } : savepoint,
    input.fork_identity, policy, {
      bootstrapArtifactHash: this.trustedBootstrapArtifactHash,
      runnerArtifactHash: this.trustedRunnerArtifactHash,
    }, this.cleanTemplateHash);
    const createTimeoutMs = this.qualified ? Math.min(idleTtlMs, ttlMs) : ttlMs;
    const createOptions = buildE2BCleanSandboxCreateOptions({
      timeoutMs: createTimeoutMs,
      metadata,
    });
    const Sandbox = await this.#sandboxClass();
    const managedCreateContext = managedBinding ? Object.freeze({
      authority: effectAuthority,
      binding: effectBinding,
      method: 'createFork',
      resourceRef: savepoint.ref,
      metadata,
      knownSandboxIds: Object.freeze([]),
    }) : null;
    // Resolving a host-owned process class is asynchronous. Re-check the
    // one-use admission bit after that await so concurrent callers cannot both
    // pass the earlier guard and allocate the same Savepoint.
    if (savepoint.allocation_attempted) {
      const error = new Error(
        'E2B allocation was already attempted; the one-use Savepoint is poisoned and cannot be retried',
      );
      error.code = 'E2B_ONE_USE_SAVEPOINT_ALLOCATION_ALREADY_ATTEMPTED';
      throw error;
    }
    if (isE2BRuntimeSdkProcessSandboxClass(Sandbox)) {
      const oversizedFile = savepoint.export_record.files.find(
        (file) => file.bytes > SDK_PROCESS_WRITE_LIMIT_BYTES,
      );
      if (oversizedFile) {
        throw new TypeError(
          `sdkProcessOptions cannot upload ${oversizedFile.path}: each file must be at most ${SDK_PROCESS_WRITE_LIMIT_BYTES} bytes`,
        );
      }
    }
    // This synchronous flip is the in-process one-use CAS. It precedes the
    // first await that could let a concurrent caller pass the admission check.
    // Any later failure is conservatively terminal for this Savepoint.
    savepoint.allocation_attempted = true;
    const createStartedAt = this.clock();
    const savepointExpectation = this.#managedCleanupExpectation(savepoint);
    const beforeAllocation = await this.cleanupJournal.get(
      savepointExpectation?.record_id ?? savepoint.record_id,
    );
    this.#assertCleanupRecordBinding(
      beforeAllocation, savepointExpectation?.managed_binding ?? savepoint.managed_binding ?? null,
    );
    if (beforeAllocation.cleanup_ref !== (savepointExpectation?.cleanup_ref ?? savepoint.cleanup_ref)
      || beforeAllocation.export_id !== (savepointExpectation?.export_id
        ?? savepoint.export_record.export_id)) {
      throw new Error('E2B allocation journal no longer matches the savepoint resource');
    }
    const allocationRecordId = savepointExpectation?.record_id ?? savepoint.record_id;
    const allocationMetadataHash = sha256Ref(metadata);
    await this.cleanupJournal.markAllocationRequested(allocationRecordId, allocationMetadataHash,
      managedBinding ? metadata : undefined);
    if (managedBinding) {
      savepoint.metadata = metadata;
      savepoint.sandbox_metadata = metadata;
    }
    this.#updateManagedResourceMetadataHash(savepoint, allocationMetadataHash);
    const allocationIntent = await this.#assertManagedRecordJournal(
      savepoint, managedBinding, 'createFork allocation intent',
    ) ?? await this.cleanupJournal.get(allocationRecordId);
    if (allocationIntent.cleanup_ref !== (savepointExpectation?.cleanup_ref ?? savepoint.cleanup_ref)
      || allocationIntent.export_id !== (savepointExpectation?.export_id
        ?? savepoint.export_record.export_id)
      || !safeEqual(allocationIntent.metadata_hash, allocationMetadataHash)) {
      throw new Error('E2B allocation intent changed before provider creation');
    }
    if (this.reconciliationEligibleRecordIds.size > 0) {
      await this.cleanupJournal.markSandboxVerifiedAbsent(allocationRecordId).catch(() => {});
      throw reconciliationRequired([...this.reconciliationEligibleRecordIds].sort());
    }
    let sandbox;
    let sandboxId = null;
    try {
      this.#revalidateQualificationTrust();
      sandbox = managedCreateContext
        ? await this.#managedProviderEffect(Sandbox, managedCreateContext, 'e2b.sandbox.create',
          (managedOptions) => Sandbox.create(this.cleanTemplateId, createOptions, managedOptions))
        : await Sandbox.create(this.cleanTemplateId, createOptions);
      sandboxId = requireString(sandbox?.sandboxId, 'E2B child sandbox id', { maxLength: 500 });
      const expectedBeforeCreate = this.#managedCleanupExpectation(
        savepoint, allocationMetadataHash,
      );
      const createdRecord = expectedBeforeCreate
        ? await this.#assertManagedRecordJournal(savepoint, managedBinding, 'sandbox birth')
        : await this.cleanupJournal.get(savepoint.record_id);
      this.#assertCleanupRecordBinding(
        createdRecord, expectedBeforeCreate?.managed_binding ?? savepoint.managed_binding ?? null,
      );
      if (createdRecord.cleanup_ref !== (expectedBeforeCreate?.cleanup_ref ?? savepoint.cleanup_ref)
        || createdRecord.export_id !== (expectedBeforeCreate?.export_id
          ?? savepoint.export_record.export_id)
        || !safeEqual(createdRecord.metadata_hash, allocationMetadataHash)) {
        throw new Error('E2B allocation journal changed after sandbox creation');
      }
      await this.cleanupJournal.markSandboxAllocated(allocationRecordId, sandboxId);
      if (!sandbox.files
        || typeof sandbox.files.write !== 'function'
        || typeof sandbox.files.read !== 'function'
        || typeof sandbox.files.remove !== 'function') {
        throw new TypeError('E2B child must expose bounded file write/read/remove operations');
      }
      if (!sandbox.commands || typeof sandbox.commands.run !== 'function') {
        throw new TypeError('E2B child must expose commands.run');
      }
      if (typeof sandbox.kill !== 'function') throw new TypeError('E2B child must expose kill');
      if (this.qualified && typeof sandbox.setTimeout !== 'function') {
        throw new TypeError('Qualified E2B child must expose provider-enforced setTimeout');
      }
      const currentManagedContext = managedCreateContext
        ? Object.freeze({ ...managedCreateContext, knownSandboxIds: Object.freeze([sandboxId]) })
        : null;
      const hardExpiresAtMs = createStartedAt.getTime() + ttlMs;
      const info = currentManagedContext
        ? await this.#managedProviderEffect(Sandbox, currentManagedContext, 'e2b.sandbox.observe',
          (managedOptions) => Sandbox.getInfo(sandboxId, {}, managedOptions))
        : await Sandbox.getInfo(sandboxId);
      const childObservation = validateE2BSandboxInfo(info, {
        sandboxId,
        templateId: this.cleanTemplateId,
        metadata,
        createdAtMs: createStartedAt.getTime(),
        hardExpiresAtMs,
        ...(this.qualified ? {
          leaseRequestedAtMs: createStartedAt.getTime(),
          leaseTimeoutMs: createTimeoutMs,
        } : {}),
        field: 'E2B clean-template child',
      });
      const leaseRecord = {
        record_id: savepoint.record_id,
        managed_binding: managedBinding,
        sandbox_id: sandboxId,
        sandbox: null,
        metadata,
        created_at: createStartedAt.toISOString(),
        expires_at: new Date(hardExpiresAtMs).toISOString(),
        lease_expires_at: this.qualified ? childObservation.deadline : null,
        last_lease: null,
      };
      sandbox = this.#managedSandboxFacade(Sandbox, sandbox, currentManagedContext);
      leaseRecord.sandbox = sandbox;
      if (this.qualified) {
        const remaining = hardExpiresAtMs - this.clock().getTime();
        await this.#armForkLease(
          leaseRecord,
          Math.min(Math.max(idleTtlMs, 60_000), remaining),
          'birth_attestation',
          currentManagedContext,
        );
      }
      const birth = await performE2BSandboxBirthHandshake({
        sandbox,
        sandboxId,
        metadata,
        templateId: this.cleanTemplateId,
        templateEvidenceHash: this.cleanTemplateHash,
        templateProvenanceHash: this.cleanTemplateProvenanceHash,
        allocationStartedAt: createStartedAt,
        bootstrapArtifactHash: this.trustedBootstrapArtifactHash,
        runnerArtifactHash: this.trustedRunnerArtifactHash,
        timeoutMs: this.birthAttestationTimeoutMs,
        clock: this.clock,
      });
      const commonBootstrap = {
        schema: 'agoragentic.risk-fork.clean-bootstrap-request.v1',
        fork_identity: cloneJson(input.fork_identity),
        capsule_hash: savepoint.capsule_hash,
        network_policy_hash: policy.policy_hash,
        clean_template_id_hash: sha256Ref(this.cleanTemplateId),
        clean_template_evidence_hash: this.cleanTemplateHash,
        metadata_hash: sha256Ref(metadata),
        expected_child_sandbox_id_hash: sha256Ref(sandboxId),
        trusted_bootstrap_artifact_hash: this.trustedBootstrapArtifactHash,
        trusted_runner_artifact_hash: this.trustedRunnerArtifactHash,
        inherited_authority_accepted: false,
        rekey_required: true,
      };
      const attest = async (phase, workspaceDigest, expectedBootEvidenceHash = null) => {
        if (this.qualified) {
          const remaining = hardExpiresAtMs - this.clock().getTime();
          await this.#armForkLease(
            leaseRecord,
            Math.min(Math.max(idleTtlMs, 60_000), remaining),
            `${phase}_bootstrap`,
            currentManagedContext,
          );
        }
        const payload = {
          ...commonBootstrap,
          phase,
          expected_workspace_digest: workspaceDigest,
          bootstrap_nonce: randomUUID(),
          request_hash: null,
        };
        payload.request_hash = sha256Ref({ ...payload, request_hash: null });
        await sandbox.files.write(IDENTITY_PATH, JSON.stringify(payload));
        // e2b@2.64.0 CommandHandle concatenates stdout and stderr internally
        // even when streaming callbacks are supplied, so those callbacks are
        // not a clean-controller memory bound. The bootstrap is therefore a
        // pinned, reviewed trusted artifact whose bounded-output behavior
        // remains a live-provider qualification assumption. The post-return
        // size check below is defense in depth, not proof of bounded retention.
        const result = await sandbox.commands.run(this.bootstrapCommand, {
          timeoutMs: Math.min(ttlMs, 60_000),
        });
        return parseBootstrapAttestation(result, {
          phase,
          bootstrapRequestHash: payload.request_hash,
          sandboxId,
          templateId: this.cleanTemplateId,
          templateHash: this.cleanTemplateHash,
          capsuleHash: savepoint.capsule_hash,
          identityHash: input.fork_identity.identity_hash,
          networkPolicyHash: policy.policy_hash,
          metadata,
          workspaceDigest,
          bootstrapArtifactHash: this.trustedBootstrapArtifactHash,
          runnerArtifactHash: this.trustedRunnerArtifactHash,
          bootEvidenceHash: expectedBootEvidenceHash,
          requireBootEvidence: true,
        }, this.clock());
      };
      const preUploadAttestation = await attest(
        'pre_upload',
        EMPTY_WORKSPACE_DIGEST,
        birth.bootEvidence.evidence_hash,
      );
      if (this.qualified) {
        const remaining = hardExpiresAtMs - this.clock().getTime();
        await this.#armForkLease(
          leaseRecord,
          Math.min(Math.max(idleTtlMs, 60_000), remaining),
          'workspace_import',
          currentManagedContext,
        );
      }
      const workspace = await readImmutableWorkspaceExport({
        export_root: this.workspaceExportDirectory,
        export_id: savepoint.export_record.export_id,
        manifest_hash: savepoint.export_record.manifest_hash,
        workspace_digest: savepoint.export_record.workspace_digest,
      });
      for (const file of workspace.files) {
        const target = `${WORKSPACE_ROOT}/${file.path.split('/').join('/')}`;
        await sandbox.files.write(target, Buffer.from(file.data_base64, 'base64'));
      }
      const postImportAttestation = await attest(
        'post_import',
        savepoint.export_record.workspace_digest,
        preUploadAttestation.boot_evidence_hash ?? null,
      );
      if (this.qualified) {
        await this.#armForkLease(leaseRecord, idleTtlMs, 'ready_idle', currentManagedContext);
      }
      const ref = `e2b-sandbox:${sandboxId}`;
      const record = {
        ref,
        schema: managedBinding
          ? 'agoragentic.risk-fork.e2b-cleanup-journal.v3'
          : 'agoragentic.risk-fork.e2b-cleanup-journal.v1',
        record_id: savepoint.record_id,
        cleanup_ref: savepoint.cleanup_ref,
        managed_binding: managedBinding,
        sandbox_id: sandboxId,
        sandbox,
        savepoint_ref: savepoint.ref,
        capsule_hash: savepoint.capsule_hash,
        parent_state_hash: savepoint.parent_state_hash,
        mcp_phase: savepoint.mcp_phase,
        mcp_server_ref: savepoint.mcp_server_ref,
        tool_name: savepoint.tool_name,
        effective_arguments_hash: savepoint.effective_arguments_hash,
        authorized_result_schema_hash: savepoint.authorized_result_schema_hash,
        identity_hash: input.fork_identity.identity_hash,
        network_policy_hash: policy.policy_hash,
        metadata,
        child_observation: childObservation,
        birth_request: birth.request,
        birth_attestation: birth.attestation,
        pre_upload_attestation: preUploadAttestation,
        post_import_attestation: postImportAttestation,
        created_at: createStartedAt.toISOString(),
        expires_at: new Date(hardExpiresAtMs).toISOString(),
        idle_ttl_ms: idleTtlMs,
        lease_expires_at: leaseRecord.lease_expires_at,
        last_lease: leaseRecord.last_lease,
        boot_evidence_hash: birth.bootEvidence.evidence_hash,
        status: 'ready',
        last_execution: null,
        last_result: null,
        destruction_status: 'not_requested',
        destroyed_verified: false,
      };
      this.#registerManagedResource(ref, 'fork', record, managedBinding);
      this.forks.set(ref, record);
      savepoint.fork_ref = ref;
      return deepFreeze({
        fork_ref: ref,
        fork_hash: sha256Ref({
          sandbox_id_hash: sha256Ref(sandboxId),
          workspace_manifest_hash: savepoint.export_record.manifest_hash,
          identity_hash: record.identity_hash,
          network_policy_hash: record.network_policy_hash,
          birth_request_hash: birth.request.request_hash,
          birth_attestation_hash: birth.attestation.attestation_hash,
          post_import_attestation_hash: postImportAttestation.attestation_hash,
          boot_evidence_hash: record.boot_evidence_hash,
        }),
        status: 'ready',
        expires_at: record.expires_at,
        isolation_class: this.capabilities.isolation_class,
        network_status: 'offline_conformance_observation_only_ipv4_ipv6_unqualified',
        lifecycle_status: 'offline_conformance_requested_not_provider_qualified',
        ttl_status: 'offline_conformance_requested_not_provider_qualified',
        idle_ttl_status: this.qualified
          ? 'provider_lease_armed_with_hard_deadline_cap'
          : 'not_qualified',
        idle_expires_at: record.lease_expires_at,
        bootstrap_status: 'untrusted_same_uid_observation_only',
        inherited_authority_accepted: false,
      });
    } catch (error) {
      if (sandboxId) {
        this.#poisonAllocationUntilReconciled(savepoint.record_id);
        if (managedBinding) {
          // Creation authority cannot compensate for an entered/ambiguous
          // allocation. Preserve its exact durable identity for a separately
          // invoked cleanup method under a fresh cleanup-only capability.
          await this.cleanupJournal.markSandboxUnknown(
            savepoint.record_id,
            errorCode(error, 'MANAGED_CREATE_OUTCOME_UNKNOWN'),
            sandboxId,
          ).catch(() => {});
          throw error;
        }
        let cleanup = { status: 'unknown' };
        try {
          const expectedRecord = this.#managedCleanupExpectation(
            savepoint, allocationMetadataHash, sandboxId,
          );
          const persisted = expectedRecord
            ? await this.#assertManagedRecordJournal(savepoint, managedBinding, 'failed-child cleanup')
            : await this.cleanupJournal.get(savepoint.record_id);
          this.#assertCleanupRecordBinding(
            persisted, expectedRecord?.managed_binding ?? savepoint.managed_binding ?? null,
          );
          if (persisted.cleanup_ref !== (expectedRecord?.cleanup_ref ?? savepoint.cleanup_ref)
            || persisted.export_id !== (expectedRecord?.export_id ?? savepoint.export_record.export_id)
            || !safeEqual(persisted.metadata_hash, allocationMetadataHash)
            || persisted.sandbox_id !== sandboxId) {
            throw new Error('E2B failed-child cleanup journal no longer matches the birth binding');
          }
          cleanup = await this.#destroyAndVerifySandbox({
            Sandbox,
            recordId: savepoint.record_id,
            sandboxId,
            sandbox,
            expectedRecord: expectedRecord ?? persisted,
          });
        } catch {
          // A substituted or unreadable journal cannot authorize a cleanup target.
          this.#poisonAllocationUntilReconciled(savepoint.record_id);
        }
        if (cleanup.status !== 'verified') {
          const cleanupError = new Error(`E2B failed-child cleanup is ${cleanup.status}`);
          cleanupError.code = 'E2B_FAILED_CHILD_CLEANUP_NOT_VERIFIED';
          throw new AggregateError(
            [error, cleanupError],
            'E2B child creation failed and cleanup absence was not verified',
          );
        }
      } else if (this.#isTrustedPreEntryNonallocationOutcome(error, Sandbox)) {
        // The authentic host-owned process rejected the create request before
        // entering the SDK because its bounded child capacity was full. That
        // response proves no provider allocation was attempted. Keep the
        // export reusable; an arbitrary caller error carrying the same code
        // remains an ambiguous outcome and follows the poison path below.
        await this.cleanupJournal.markSandboxVerifiedAbsent(savepoint.record_id);
        await this.#clearAllocationPoisonIfFullyAbsent(savepoint.record_id);
        // Keep the in-memory one-use fence held until durable absence and the
        // journal clear both succeed. A concurrent retry must not race these
        // writes and allocate while recovery bookkeeping is incomplete.
        savepoint.allocation_attempted = false;
      } else {
        this.#poisonAllocationUntilReconciled(savepoint.record_id);
        await this.cleanupJournal.markSandboxUnknown(
          savepoint.record_id,
          errorCode(error, 'ALLOCATION_OUTCOME_UNKNOWN'),
        );
      }
      throw error;
    }
  }

  async getForkStatus(input = {}, context = undefined, effectAuthority = null) {
    this.#requireConfigured('getForkStatus');
    this.#requireForkRuntimeEnabled('getForkStatus');
    this.#revalidateQualificationTrust();
    assertAllowedKeys(input, ['fork_ref'], 'E2B getForkStatus input');
    const record = this.#forkRecord(requireString(input.fork_ref, 'fork_ref'));
    const managedBinding = this.#assertRecordContext(record, context, 'getForkStatus');
    const effectBinding = managedBinding ? stableManagedEffectBinding(context) : null;
    const assertStatusScope = () => assertManagedEffectAuthorityScope(
      effectAuthority, effectBinding, 'getForkStatus', record.ref,
    );
    const fenceStatus = async () => {
      assertStatusScope();
      const assertCurrent = await this.#authorizeManagedEffect(
        effectAuthority, 'e2b.sandbox.observe', { ref: record.ref, binding: effectBinding },
      );
      assertCurrent();
      assertStatusScope();
    };
    if (managedBinding) {
      if (!isManagedEffectAuthority(effectAuthority)) {
        throw new Error('Managed E2B getForkStatus requires a worker-issued effect authority');
      }
      assertStatusScope();
    }
    await this.#assertManagedRecordJournal(record, managedBinding, 'getForkStatus');
    if (managedBinding) {
      await fenceStatus();
      assertStatusScope(); // Recheck in this continuation before a cached return.
    }
    if (record.destroyed_verified) {
      return deepFreeze({
        fork_ref: record.ref,
        status: 'destroyed',
        provider_state: 'absent',
        expires_at: record.expires_at,
        evidence_status: 'verified',
      });
    }
    const Sandbox = await this.#sandboxClass();
    if (managedBinding) {
      await fenceStatus();
      let info = null;
      try {
        const observed = await this.#managedGetInfo(Sandbox, record, record.sandbox_id, effectAuthority);
        validateE2BSandboxInfo(observed, {
          sandboxId: record.sandbox_id,
          templateId: this.cleanTemplateId,
          metadata: record.metadata,
          createdAtMs: Date.parse(record.created_at),
          hardExpiresAtMs: Date.parse(record.expires_at),
          ...(this.qualified && record.last_lease ? {
            leaseRequestedAtMs: Date.parse(record.last_lease.requested_at),
            leaseTimeoutMs: record.last_lease.timeout_ms,
          } : {}),
          field: 'E2B child status',
        });
        info = observed;
      } catch {
        // Observation is not cleanup authority. Even a typed 404 must not
        // enumerate, reconcile the journal or promote absence under this method.
      }
      // Do not catch authority loss after the awaited SDK response. A delayed
      // observation cannot revive a retired method or return verified status.
      await fenceStatus();
      this.#assertRecordContext(record, context, 'getForkStatus');
      assertStatusScope();
      return deepFreeze({
        fork_ref: record.ref,
        status: info ? record.status : 'unknown',
        provider_state: info ? info.state : 'unknown',
        expires_at: record.expires_at,
        ...(info ? { idle_expires_at: record.lease_expires_at } : {}),
        evidence_status: info ? 'verified_present' : 'unknown',
      });
    }
    try {
      const info = await Sandbox.getInfo(record.sandbox_id);
      validateE2BSandboxInfo(info, {
        sandboxId: record.sandbox_id,
        templateId: this.cleanTemplateId,
        metadata: record.metadata,
        createdAtMs: Date.parse(record.created_at),
        hardExpiresAtMs: Date.parse(record.expires_at),
        ...(this.qualified && record.last_lease ? {
          leaseRequestedAtMs: Date.parse(record.last_lease.requested_at),
          leaseTimeoutMs: record.last_lease.timeout_ms,
        } : {}),
        field: 'E2B child status',
      });
      return deepFreeze({
        fork_ref: record.ref,
        status: record.status,
        provider_state: info.state,
        expires_at: record.expires_at,
        idle_expires_at: record.lease_expires_at,
        evidence_status: 'verified_present',
      });
    } catch (error) {
      if (isSandboxNotFound(error)) {
        const absence = await this.#verifySandboxAbsent(
          Sandbox,
          record.record_id,
          record.sandbox_id,
          record,
        );
        if (absence.status !== 'verified') {
          return deepFreeze({
            fork_ref: record.ref,
            status: 'unknown',
            provider_state: 'unknown',
            expires_at: record.expires_at,
            evidence_status: 'unknown',
          });
        }
        record.destroyed_verified = true;
        record.destruction_status = 'verified_absent_stable_observation';
        record.status = 'destroyed';
        return deepFreeze({
          fork_ref: record.ref,
          status: 'absent',
          provider_state: 'absent',
          expires_at: record.expires_at,
          evidence_status: 'verified_absent',
        });
      }
      return deepFreeze({
        fork_ref: record.ref,
        status: 'unknown',
        provider_state: 'unknown',
        expires_at: record.expires_at,
        evidence_status: 'unknown',
      });
    }
  }

  async executeInFork(input = {}, context = undefined, effectAuthority = null) {
    if (input && typeof input === 'object' && Object.hasOwn(input, 'operation')) {
      validateChildOperation(input.operation, 'operation');
    }
    this.#requireConfigured('executeInFork');
    this.#requireForkRuntimeEnabled('executeInFork');
    this.#revalidateQualificationTrust();
    assertAllowedKeys(
      input,
      ['fork_ref', 'operation', 'execution_mode', 'timeout_ms', 'scoped_credentials'],
      'E2B executeInFork input',
    );
    const record = this.#forkRecord(requireString(input.fork_ref, 'fork_ref'));
    const managedBinding = this.#assertRecordContext(record, context, 'executeInFork');
    const effectBinding = managedBinding ? stableManagedEffectBinding(context) : null;
    const managedExecuteContext = managedBinding ? Object.freeze({
      authority: effectAuthority,
      binding: effectBinding,
      method: 'executeInFork',
      resourceRef: record.ref,
      metadata: record.metadata,
      knownSandboxIds: Object.freeze([record.sandbox_id]),
    }) : null;
    if (managedBinding) {
      if (!isManagedEffectAuthority(effectAuthority)) {
        throw new Error('Managed E2B executeInFork requires a worker-issued effect authority');
      }
      assertManagedEffectAuthorityScope(
        effectAuthority, effectBinding, 'executeInFork', input.fork_ref,
      );
      const assertCurrent = await this.#authorizeManagedEffect(
        effectAuthority, 'e2b.sandbox.observe',
        { ref: input.fork_ref, binding: effectBinding }, input.fork_ref,
      );
      assertCurrent();
    }
    await this.#assertManagedRecordJournal(record, managedBinding, 'executeInFork');
    if (record.destroyed_verified || record.destruction_status !== 'not_requested') {
      throw new Error('Cannot execute after E2B child destruction begins');
    }
    if (record.status !== 'ready' && record.status !== 'tainted') {
      throw new Error(`Cannot execute while E2B child status is ${record.status}`);
    }
    if (this.clock().getTime() >= Date.parse(record.expires_at)) {
      throw new Error('Cannot execute in an expired E2B child');
    }
    if (input.scoped_credentials !== undefined && input.scoped_credentials !== null) {
      assertPlainObject(input.scoped_credentials, 'scoped_credentials');
      if (Object.keys(input.scoped_credentials).length > 0) {
        throw new Error('Risk Fork children must not receive credentials or execution authority');
      }
    }
    const executionMode = input.execution_mode === 'prepare_only'
      ? 'prepare_only'
      : input.execution_mode === 'isolated_execution'
        ? 'isolated_execution'
        : null;
    if (!executionMode) throw new TypeError('execution_mode is invalid');
    const operation = assertStrictSecretFreeJson(input.operation, 'operation');
    const timeoutMs = boundedInteger(input.timeout_ms ?? 60_000, 'timeout_ms', {
      min: 100,
      max: 10 * 60 * 1000,
    });
    const remainingMs = Date.parse(record.expires_at) - this.clock().getTime();
    if (timeoutMs > remainingMs) throw new Error('Execution timeout exceeds the child hard deadline');
    const jobId = `rfj_${randomUUID().replaceAll('-', '')}`;
    const jobPath = `${JOB_PATH}.${jobId}.json`;
    const resultPath = `${RESULT_PATH}.${jobId}.json`;
    const job = {
      schema: 'agoragentic.risk-fork.runner-job.v1',
      job_id: jobId,
      parent_state_hash: record.parent_state_hash,
      capsule_hash: record.capsule_hash,
      identity_hash: record.identity_hash,
      provider_ref: this.id,
      template_id_hash: sha256Ref(this.cleanTemplateId),
      mcp_phase: record.mcp_phase,
      mcp_server_ref: record.mcp_server_ref,
      tool_name: record.tool_name,
      effective_arguments_hash: record.effective_arguments_hash,
      network_policy_hash: record.network_policy_hash,
      operation_hash: sha256Ref(operation),
      execution_mode: executionMode,
      expected_result_schema_hash: record.authorized_result_schema_hash,
      operation,
      result_path: resultPath,
      job_hash: null,
    };
    job.job_hash = sha256Ref({ ...job, job_hash: null });
    assertStrictSecretFreeJson(job, 'E2B runner job');
    const started = this.clock();
    const controllerDeadlineAt = performance.now() + timeoutMs;
    record.status = 'executing';
    try {
      if (this.qualified) {
        const executionLeaseMs = Math.min(
          timeoutMs + EXECUTION_CLEANUP_MARGIN_MS,
          Date.parse(record.expires_at) - this.clock().getTime(),
        );
        await this.#armForkLease(record, executionLeaseMs, 'execution_window', managedExecuteContext);
      }
      await record.sandbox.files.remove(resultPath, managedExecuteContext).catch((error) => {
        if (!isRemoteFileNotFound(error)) throw error;
      });
      await record.sandbox.files.write(jobPath, JSON.stringify(job), managedExecuteContext);
      const command = `${this.runnerCommand} --job ${jobPath} --result ${resultPath}`;
      const commandBudgetMs = Math.floor(controllerDeadlineAt - performance.now());
      if (commandBudgetMs <= 0) {
        const error = new Error(`E2B controller execution timeout after ${timeoutMs}ms`);
        error.code = 'E2B_CONTROLLER_EXECUTION_TIMEOUT';
        throw error;
      }
      const commandResult = await withControllerDeadline(
        record.sandbox.commands.run(command, { timeoutMs }, managedExecuteContext),
        commandBudgetMs,
      );
      assertCommandSucceeded(commandResult, 'E2B trusted runner command');
      const resultBudgetMs = Math.floor(controllerDeadlineAt - performance.now());
      if (resultBudgetMs <= 0) {
        const error = new Error(`E2B controller execution timeout after ${timeoutMs}ms`);
        error.code = 'E2B_CONTROLLER_EXECUTION_TIMEOUT';
        throw error;
      }
      const raw = await readBoundedResultBytes(record.sandbox.files, resultPath, {
        maxBytes: MAX_RESULT_BYTES,
        totalTimeoutMs: resultBudgetMs,
        idleTimeoutMs: Math.min(
          MAX_RESULT_STREAM_IDLE_TIMEOUT_MS,
          Math.max(
            MIN_RESULT_STREAM_IDLE_TIMEOUT_MS,
            Math.floor(resultBudgetMs / 4),
          ),
        ),
      }, managedExecuteContext);
      const text = raw.toString('utf8');
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error('E2B trusted runner returned invalid JSON');
      }
      parsed = parseRunnerResult(parsed, {
        job_id: job.job_id,
        job_hash: job.job_hash,
        parent_state_hash: job.parent_state_hash,
        capsule_hash: job.capsule_hash,
        identity_hash: job.identity_hash,
        provider_ref: job.provider_ref,
        template_id_hash: job.template_id_hash,
        mcp_phase: job.mcp_phase,
        mcp_server_ref: job.mcp_server_ref,
        tool_name: job.tool_name,
        effective_arguments_hash: job.effective_arguments_hash,
        network_policy_hash: job.network_policy_hash,
        operation_hash: job.operation_hash,
        execution_mode: job.execution_mode,
        trusted_runner_artifact_hash: this.trustedRunnerArtifactHash,
        expected_result_schema_hash: job.expected_result_schema_hash,
        operation_kind: operation.kind,
      });
      if (parsed.status === 'rejected') {
        const rejectionError = new Error(
          'E2B trusted runner rejected an unsupported MCP result without retry',
        );
        rejectionError.name = 'E2BMcpWireResultRejectedError';
        Object.defineProperties(rejectionError, {
          code: { enumerable: true, value: parsed.rejection_code },
          rejection_evidence: {
            enumerable: true,
            value: parsed.rejection_evidence,
          },
          rejection_evidence_hash: {
            enumerable: true,
            value: parsed.rejection_evidence_hash,
          },
          runner_rejection_artifact_hash: {
            enumerable: true,
            value: sha256Ref(parsed),
          },
        });
        throw rejectionError;
      }
      const completed = this.clock();
      const executionRecord = {
        started_at: started.toISOString(),
        completed_at: completed.toISOString(),
        duration_ms: Math.max(0, completed.getTime() - started.getTime()),
        result_hash: sha256Ref(parsed),
        command: commandMeasurements(commandResult),
      };
      if (this.qualified) {
        await this.#armForkLease(record, record.idle_ttl_ms, 'post_execution_idle', managedExecuteContext);
      }
      record.status = 'tainted';
      record.last_result = cloneJson(parsed);
      record.last_execution = executionRecord;
      return deepFreeze({
        status: 'completed',
        taint_status: 'TAINTED',
        commit_candidate: cloneJson(parsed.commit_candidate),
        result_hash: executionRecord.result_hash,
        measurements: cloneJson(executionRecord),
        authority_granted: false,
      });
    } catch (error) {
      record.status = 'failed';
      this.#poisonAllocationUntilReconciled(record.record_id);
      if (managedBinding) {
        await this.cleanupJournal.markSandboxUnknown(
          record.record_id, errorCode(error, 'MANAGED_EXECUTION_OUTCOME_UNKNOWN'), record.sandbox_id,
        ).catch(() => {});
        throw error;
      }
      const Sandbox = await this.#sandboxClass();
      let cleanup = { status: 'unknown' };
      try {
        const expectedRecord = await this.#assertManagedRecordJournal(
          record, managedBinding, 'executeInFork cleanup',
        ) ?? await this.cleanupJournal.get(record.record_id);
        cleanup = await this.#destroyAndVerifySandbox({
          Sandbox,
          recordId: record.record_id,
          sandboxId: record.sandbox_id,
          sandbox: record.sandbox,
          expectedRecord,
        });
      } catch {
        // A mismatched journal cannot authorize a destructive cleanup target.
        this.#poisonAllocationUntilReconciled(record.record_id);
      }
      if (cleanup.status === 'verified') {
        record.destroyed_verified = true;
        record.destruction_status = 'verified_destroyed_after_execution_failure';
        const typedMcpRejection = error?.name === 'E2BMcpWireResultRejectedError'
          && typeof error?.code === 'string'
          && error?.rejection_evidence;
        const executionError = new Error(
          typedMcpRejection
            ? 'E2B child rejected an unsupported MCP result; child destruction and absence were independently verified'
            : 'E2B execution or result binding failed; child destruction and absence were independently verified',
          { cause: error },
        );
        if (typedMcpRejection) {
          executionError.name = 'E2BMcpWireResultRejectedError';
          Object.defineProperties(executionError, {
            code: { enumerable: true, value: error.code },
            rejection_evidence: {
              enumerable: true,
              value: error.rejection_evidence,
            },
            rejection_evidence_hash: {
              enumerable: true,
              value: error.rejection_evidence_hash,
            },
            runner_rejection_artifact_hash: {
              enumerable: true,
              value: error.runner_rejection_artifact_hash,
            },
          });
        } else {
          executionError.code = 'E2B_EXECUTION_FAILED_CHILD_VERIFIED_ABSENT';
        }
        throw executionError;
      }
      const cleanupError = new Error(`E2B execution failed and child cleanup is ${cleanup.status}`);
      cleanupError.code = 'E2B_EXECUTION_FAILURE_CLEANUP_NOT_VERIFIED';
      throw new AggregateError(
        [error, cleanupError],
        'E2B execution failed and child absence was not verified',
      );
    } finally {
      if (managedExecuteContext) {
        let removalFailure = null;
        for (const target of [jobPath, resultPath]) {
          try { await record.sandbox.files.remove(target, managedExecuteContext); }
          catch (error) { if (!isRemoteFileNotFound(error)) removalFailure ??= error; }
        }
        if (removalFailure) throw removalFailure;
      } else {
        await record.sandbox.files.remove(jobPath).catch(() => {});
        await record.sandbox.files.remove(resultPath).catch(() => {});
      }
    }
  }

  async collectEvidence(input = {}, context = undefined) {
    this.#requireConfigured('collectEvidence');
    this.#requireForkRuntimeEnabled('collectEvidence');
    this.#revalidateQualificationTrust();
    assertAllowedKeys(input, ['fork_ref'], 'E2B collectEvidence input');
    const record = this.#forkRecord(requireString(input.fork_ref, 'fork_ref'));
    const managedBinding = this.#assertRecordContext(record, context, 'collectEvidence');
    await this.#assertManagedRecordJournal(record, managedBinding, 'collectEvidence');
    const evidence = {
      fork_ref_hash: sha256Ref(record.ref),
      status: record.status,
      identity_hash: record.identity_hash,
      network_policy_hash: record.network_policy_hash,
      child_observation_hash: record.child_observation.observation_hash,
      birth_request_hash: record.birth_request.request_hash,
      birth_attestation_hash: record.birth_attestation.attestation_hash,
      pre_upload_attestation_hash: record.pre_upload_attestation.attestation_hash,
      post_import_attestation_hash: record.post_import_attestation.attestation_hash,
      runner_status: record.last_execution ? 'observed' : 'not_run',
      destruction_status: record.destruction_status,
      last_execution: cloneJson(record.last_execution),
      raw_stdout_included: false,
      raw_stderr_included: false,
      credentials_included: false,
      wallet_material_included: false,
      execution_authority_included: false,
      qualification_evidence_hash: this.qualificationEvidence?.evidence_hash ?? null,
      qualification_status: this.qualified ? 'verified' : 'not_run',
      boot_evidence_hash: record.boot_evidence_hash,
      idle_ttl_ms: record.idle_ttl_ms,
      lease_expires_at: record.lease_expires_at,
      lease_observation_hash: record.last_lease?.observation_hash ?? null,
      provider_live_qualification: this.qualified ? 'verified' : 'not_run',
      containment_claim: this.qualified ? 'verified' : 'not_verified',
    };
    return deepFreeze({ ...evidence, evidence_hash: sha256Ref(evidence) });
  }

  async collectDiff(input = {}, context = undefined) {
    this.#requireConfigured('collectDiff');
    this.#requireForkRuntimeEnabled('collectDiff');
    this.#revalidateQualificationTrust();
    assertAllowedKeys(input, ['fork_ref'], 'E2B collectDiff input');
    const record = this.#forkRecord(requireString(input.fork_ref, 'fork_ref'));
    const managedBinding = this.#assertRecordContext(record, context, 'collectDiff');
    await this.#assertManagedRecordJournal(record, managedBinding, 'collectDiff');
    const diff = record.last_result?.commit_candidate;
    if (!diff || diff.type !== 'WORKSPACE_DIFF') {
      throw new Error('E2B runner did not produce a WORKSPACE_DIFF candidate');
    }
    return cloneJson(diff);
  }

  async suspendFork(input = {}, context = undefined) {
    this.#requireConfigured('suspendFork');
    this.#requireForkRuntimeEnabled('suspendFork');
    this.#revalidateQualificationTrust();
    if (this.#managedResourceBindingRequired && !context) {
      throw new TypeError('managed E2B resource context is required for suspendFork');
    }
    throw new Error('E2B clean-template Risk Fork forbids pause, resume, and persistent suspension');
  }

  async destroyFork(input = {}, context = undefined, effectAuthority = null) {
    this.#requireConfigured('destroyFork');
    this.#requireForkRuntimeEnabled('destroyFork');
    this.#revalidateCleanupProvenance();
    assertAllowedKeys(
      input,
      ['fork_ref', 'reason', 'cleanup_request'],
      'E2B destroyFork input',
    );
    const record = this.#forkRecord(requireString(input.fork_ref, 'fork_ref'), true);
    const managedBinding = this.#assertRecordContext(record, context, 'destroyFork');
    const currentJournal = await this.#assertManagedRecordJournal(record, managedBinding, 'destroyFork');
    if (input.cleanup_request) {
      verifyCleanupVerificationRequest(input.cleanup_request, {
        provider_id: this.id,
        resource_kind: 'fork',
        resource_ref: record.ref,
      });
    }
    if (record.destroyed_verified) {
      return deepFreeze({
        fork_ref: record.ref,
        status: 'already_destroyed_verified',
        evidence_status: 'verified',
      });
    }
    record.destruction_status = 'destroy_requested';
    this.#poisonAllocationUntilReconciled(record.record_id);
    const persisted = currentJournal ?? await this.cleanupJournal.get(record.record_id);
    this.#assertCleanupRecordBinding(persisted, managedBinding);
    const Sandbox = await this.#sandboxClass();
    try {
      const outcome = await this.#killBoundSandbox({
        Sandbox, recordId: record.record_id, sandboxId: record.sandbox_id,
        expectedRecord: persisted,
        authority: effectAuthority,
      });
      if (outcome.status !== 'observed' && outcome.status !== 'verified') {
        const error = new Error('E2B bound cleanup request could not be verified');
        error.code = outcome.error_code ?? 'E2B_KILL_OUTCOME_UNKNOWN';
        throw error;
      }
      if (outcome.status === 'verified') {
        record.destroyed_verified = true;
        record.destruction_status = 'verified_destroyed';
        record.status = 'destroyed';
        return deepFreeze({
          fork_ref: record.ref, status: 'already_destroyed_verified',
          evidence_status: 'verified', evidence_hash: outcome.evidence_hash,
        });
      }
      record.destruction_status = 'kill_observed';
      return deepFreeze({
        fork_ref: record.ref,
        status: 'destroy_requested_observed',
        evidence_status: 'observed',
        evidence_hash: sha256Ref({
          sandbox_id_hash: sha256Ref(record.sandbox_id),
          request: 'kill',
          provider_result: 'returned_without_error',
        }),
      });
    } catch (error) {
      record.destruction_status = 'kill_unknown';
      this.#poisonAllocationUntilReconciled(record.record_id);
      await this.cleanupJournal.markSandboxUnknown(
        record.record_id,
        errorCode(error, 'E2B_KILL_FAILED'),
        record.sandbox_id,
      );
      return deepFreeze({
        fork_ref: record.ref,
        status: 'unknown',
        evidence_status: 'unknown',
        error_code: 'E2B_KILL_OUTCOME_UNKNOWN',
      });
    }
  }

  async verifyDestroyed(input = {}, context = undefined, effectAuthority = null) {
    this.#requireConfigured('verifyDestroyed');
    this.#requireForkRuntimeEnabled('verifyDestroyed');
    this.#revalidateCleanupProvenance();
    assertAllowedKeys(
      input,
      ['fork_ref', 'cleanup_request'],
      'E2B verifyDestroyed input',
    );
    const record = this.#forkRecord(requireString(input.fork_ref, 'fork_ref'), true);
    const managedBinding = this.#assertRecordContext(record, context, 'verifyDestroyed');
    const currentJournal = await this.#assertManagedRecordJournal(record, managedBinding, 'verifyDestroyed');
    const cleanupRequest = input.cleanup_request
      ? verifyCleanupVerificationRequest(input.cleanup_request, {
          provider_id: this.id,
          resource_kind: 'fork',
          resource_ref: record.ref,
        })
      : createCleanupVerificationRequest({
          provider_id: this.id,
          resource_kind: 'fork',
          resource_ref: record.ref,
          requested_at: this.clock(),
          request_nonce: randomUUID(),
        });
    this.#poisonAllocationUntilReconciled(record.record_id);
    const Sandbox = await this.#sandboxClass();
    const persisted = currentJournal ?? await this.cleanupJournal.get(record.record_id);
    this.#assertCleanupRecordBinding(persisted, managedBinding);
    const result = await this.#verifySandboxAbsent(
      Sandbox, record.record_id, record.sandbox_id,
      persisted, effectAuthority,
    );
    if (result.status === 'verified') {
      record.destroyed_verified = true;
      record.destruction_status = 'verified_destroyed';
      record.status = 'destroyed';
    }
    const observationHash = result.evidence_hash ?? sha256Ref({
      provider_id: this.id,
      fork_ref: record.ref,
      sandbox_id_hash: sha256Ref(record.sandbox_id),
      status: result.status,
      outcome: result.outcome,
      destruction_status: record.destruction_status,
    });
    return createCleanupVerificationEvidence(cleanupRequest, {
      status: result.status,
      outcome: result.outcome,
      evidence_ref: result.evidence_ref ?? null,
      observation_hash: observationHash,
      observed_at: this.clock(),
    });
  }

  async destroySavepoint(input = {}, context = undefined, effectAuthority = null) {
    this.#requireConfigured('destroySavepoint');
    this.#revalidateCleanupProvenance();
    assertAllowedKeys(
      input,
      ['savepoint_ref', 'cleanup_request'],
      'E2B destroySavepoint input',
    );
    const record = this.#savepointRecord(requireString(input.savepoint_ref, 'savepoint_ref'), true);
    const managedBinding = this.#assertRecordContext(record, context, 'destroySavepoint');
    await this.#assertManagedRecordJournal(record, managedBinding, 'destroySavepoint');
    if (input.cleanup_request) {
      verifyCleanupVerificationRequest(input.cleanup_request, {
        provider_id: this.id,
        resource_kind: 'savepoint',
        resource_ref: record.ref,
      });
    }
    if (record.destroyed) {
      return deepFreeze({
        savepoint_ref: record.ref,
        status: 'already_destroyed_verified',
        evidence_status: 'verified',
      });
    }
    this.#poisonAllocationUntilReconciled(record.record_id);
    try {
      const persisted = await this.cleanupJournal.get(record.record_id);
      this.#assertCleanupRecordBinding(persisted, record.managed_binding ?? null);
      if (persisted.export_id !== record.export_record.export_id) {
        throw new Error('E2B cleanup savepoint export binding mismatch');
      }
      if (persisted.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3'
        && !this.#offlineConformance && !isManagedEffectAuthority(effectAuthority)) {
        throw new Error('Managed E2B export cleanup requires a live worker-issued effect fence');
      }
      await this.cleanupJournal.markExportCleanupRequested(record.record_id);
      await destroyImmutableWorkspaceExport({
        export_root: this.#cleanupPolicy.exportRoot,
        export_id: record.export_record.export_id,
        ...(record.schema === 'agoragentic.risk-fork.e2b-cleanup-journal.v3' && effectAuthority ? {
          beforeEffect: async (operation) => this.#authorizeManagedEffect(effectAuthority, operation, record),
        } : {}),
      });
      return deepFreeze({
        savepoint_ref: record.ref,
        status: 'destroy_requested_observed',
        evidence_status: 'observed',
        evidence_hash: sha256Ref({
          export_ref_hash: sha256Ref(record.ref),
          request: 'destroy_local_export',
        }),
      });
    } catch (error) {
      this.#poisonAllocationUntilReconciled(record.record_id);
      await this.cleanupJournal.markExportUnknown(
        record.record_id,
        errorCode(error, 'EXPORT_DELETE_FAILED'),
      ).catch(() => {});
      return deepFreeze({
        savepoint_ref: record.ref,
        status: 'unknown',
        evidence_status: 'unknown',
        error_code: 'E2B_LOCAL_EXPORT_DELETE_UNKNOWN',
      });
    }
  }

  async verifySavepointDestroyed(input = {}, context = undefined, _effectAuthority = null) {
    this.#requireConfigured('verifySavepointDestroyed');
    this.#revalidateCleanupProvenance();
    assertAllowedKeys(
      input,
      ['savepoint_ref', 'cleanup_request'],
      'E2B verifySavepointDestroyed input',
    );
    const record = this.#savepointRecord(requireString(input.savepoint_ref, 'savepoint_ref'), true);
    const managedBinding = this.#assertRecordContext(record, context, 'verifySavepointDestroyed');
    await this.#assertManagedRecordJournal(record, managedBinding, 'verifySavepointDestroyed');
    const cleanupRequest = input.cleanup_request
      ? verifyCleanupVerificationRequest(input.cleanup_request, {
          provider_id: this.id,
          resource_kind: 'savepoint',
          resource_ref: record.ref,
        })
      : createCleanupVerificationRequest({
          provider_id: this.id,
          resource_kind: 'savepoint',
          resource_ref: record.ref,
          requested_at: this.clock(),
          request_nonce: randomUUID(),
        });
    this.#poisonAllocationUntilReconciled(record.record_id);
    let absent;
    try {
      const persisted = await this.cleanupJournal.get(record.record_id);
      this.#assertCleanupRecordBinding(persisted, record.managed_binding ?? null);
      if (persisted.export_id !== record.export_record.export_id) {
        throw new Error('E2B cleanup savepoint export binding mismatch');
      }
      absent = await verifyImmutableWorkspaceExportDestroyed({
        export_root: this.#cleanupPolicy.exportRoot,
        export_id: record.export_record.export_id,
      });
    } catch (error) {
      this.#poisonAllocationUntilReconciled(record.record_id);
      await this.cleanupJournal.markExportUnknown(
        record.record_id,
        errorCode(error, 'EXPORT_ABSENCE_CHECK_FAILED'),
      ).catch(() => {});
      return createCleanupVerificationEvidence(cleanupRequest, {
        status: 'unknown',
        outcome: 'unknown',
        evidence_ref: null,
        observation_hash: sha256Ref({
          provider_id: this.id,
          savepoint_ref: record.ref,
          status: 'unknown',
          error_code: errorCode(error, 'EXPORT_ABSENCE_CHECK_FAILED'),
        }),
        observed_at: this.clock(),
      });
    }
    if (!absent) {
      this.#poisonAllocationUntilReconciled(record.record_id);
      await this.cleanupJournal.markExportUnknown(record.record_id, 'EXPORT_STILL_PRESENT');
      return createCleanupVerificationEvidence(cleanupRequest, {
        status: 'failed',
        outcome: 'failure',
        evidence_ref: null,
        observation_hash: sha256Ref({
          provider_id: this.id,
          savepoint_ref: record.ref,
          absent: false,
        }),
        observed_at: this.clock(),
      });
    }
    record.destroyed = true;
    await this.cleanupJournal.markExportVerifiedAbsent(record.record_id);
    await this.#clearAllocationPoisonIfFullyAbsent(record.record_id);
    const evidence = {
      export_ref_hash: sha256Ref(record.ref),
      absent: true,
      provider_snapshot_created: false,
    };
    return createCleanupVerificationEvidence(cleanupRequest, {
      status: 'verified',
      outcome: 'success',
      evidence_ref: `e2b-export-absence:${evidence.export_ref_hash.slice(7, 23)}`,
      observation_hash: sha256Ref(evidence),
      observed_at: this.clock(),
    });
  }
}

export const E2B_RISK_FORK_PATHS = Object.freeze({
  identity: IDENTITY_PATH,
  job: JOB_PATH,
  result: RESULT_PATH,
});
