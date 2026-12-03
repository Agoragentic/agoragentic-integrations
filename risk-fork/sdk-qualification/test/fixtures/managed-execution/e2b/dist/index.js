'use strict';
// Only synthetic state in the owned network-none lab. No shell, socket, real
// sandbox or provider implementation exists in this test package.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const root = '/tmp/risk-fork-managed-execution';
function privateFile(name, flags, fn) {
  if (flags & (fs.constants.O_CREAT | fs.constants.O_TRUNC)) throw new Error('Synthetic fixture cannot create or truncate files');
  const fd = fs.openSync(root + '/' + name, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077)) {
      throw new Error('Synthetic fixture requires precreated private files');
    }
    return fn(fd);
  } finally { fs.closeSync(fd); }
}
function append(fd, text) {
  const bytes = Buffer.from(text);
  for (let offset = 0; offset < bytes.length;) {
    const size = fs.writeSync(fd, bytes, offset, bytes.length - offset);
    if (size <= 0) throw new Error('Synthetic receipt write made no progress');
    offset += size;
  }
}
const config = () => privateFile('state.json', fs.constants.O_RDONLY, (fd) => JSON.parse(fs.readFileSync(fd, 'utf8')));
const effect = (kind, extra = {}) => privateFile('effects.jsonl', fs.constants.O_WRONLY | fs.constants.O_APPEND,
  (fd) => append(fd, JSON.stringify({ kind, pid: process.pid, ...extra }) + '\n'));
const sorted = (v) => Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, sorted(v[key])])) : v;
const hash = (v) => 'sha256:' + createHash('sha256').update(JSON.stringify(sorted(v))).digest('hex');
const files = new Map();
const sandboxId = 'synthetic-execution-child';
let options; let template; let present = false; let boot;
const bytes = (v) => Buffer.from(JSON.stringify(sorted(v)) + '\n');
function birth(trigger, data) {
  const requestPath = trigger.replace(/\.ready$/, '.json');
  const request = JSON.parse(files.get(requestPath));
  if (Buffer.from(data).toString().trim() !== request.request_hash) throw new Error('Synthetic birth trigger mismatch');
  const state = config();
  boot = { ...state.boot, boot_nonce: request.birth_nonce, evidence_hash: null };
  boot.evidence_hash = hash(boot);
  const attestation = {
    schema: 'agoragentic.risk-fork.e2b-birth-attestation.v2',
    status: 'untrusted_observation', trust_status: 'untrusted_same_uid_self_assertion',
    birth_request_hash: request.request_hash, boot_evidence_hash: boot.evidence_hash,
    ...Object.fromEntries(['sandbox_id_hash', 'provider_metadata_hash', 'template_id_hash',
      'template_evidence_hash', 'template_provenance_hash', 'allocation_started_at'].map((key) => [key, request[key]])),
    birth_nonce_hash: hash(request.birth_nonce), observed_at: state.now,
    expires_at: new Date(Math.min(Date.parse(request.expires_at), Date.parse(boot.expires_at))).toISOString(),
    claims: { request_canonical_observed: true, request_consumed_once_observed: true,
      boot_observation_hash_bound: true, observed_after_allocation: true, privileged_producer_verified: false },
    authority_flags: request.authority_flags, attestation_hash: null,
  };
  attestation.attestation_hash = hash(attestation);
  const directory = trigger.slice(0, trigger.lastIndexOf('/'));
  files.set(directory + '/boot-evidence.json', bytes(boot));
  files.set(requestPath.replace('birth-request.', 'birth-attestation.'), bytes(attestation));
  files.set(requestPath.replace('birth-request.', 'birth-consumed.'), files.get(requestPath));
  files.set(trigger.replace('birth-request.', 'birth-consumed.'), files.get(trigger));
  files.delete(requestPath); files.delete(trigger);
}
function info() {
  if (!present) throw new SandboxNotFoundError('Synthetic child absent');
  return { sandboxId, templateId: template, metadata: options.metadata, state: 'running',
    allowInternetAccess: false, network: options.network, lifecycle: options.lifecycle,
    volumeMounts: [], endAt: new Date(Date.parse(config().now) + options.timeoutMs) };
}
const child = {
  sandboxId,
  files: {
    async write(target, data) {
      effect('write', { path: target }); files.set(target, Buffer.from(data));
      if (target.includes('/birth-request.') && target.endsWith('.ready')) birth(target, data);
    },
    async read(target) {
      effect('read', { path: target });
      if (!files.has(target)) throw new FileNotFoundError('Synthetic file absent');
      const value = Buffer.from(files.get(target));
      if (config().failStreamRead === true) {
        return new ReadableStream({ pull() {
          effect('read-next-failure', { path: target });
          throw new Error('Synthetic SDK stream failure after dispatch');
        } }, { highWaterMark: 0 });
      }
      return new ReadableStream({ start(controller) { controller.enqueue(value); controller.close(); } });
    },
    async remove(target) { effect('remove', { path: target }); files.delete(target); },
  },
  commands: {
    async run(command) {
      effect('command', { command });
      const state = config();
      if (command === 'synthetic-bootstrap') {
        const request = [...files.values()].map((v) => { try { return JSON.parse(v); } catch { return null; } })
          .find((v) => v?.schema === 'agoragentic.risk-fork.clean-bootstrap-request.v1');
        if (!request) throw new Error('Synthetic bootstrap request absent');
        const statement = {
          schema: 'agoragentic.risk-fork.child-bootstrap-attestation.v1', phase: request.phase, status: 'verified',
          bootstrap_request_hash: request.request_hash, child_sandbox_id_hash: hash(sandboxId),
          template_id_hash: hash(template), template_evidence_hash: state.templateHash,
          capsule_hash: request.capsule_hash, identity_hash: request.fork_identity.identity_hash,
          network_policy_hash: request.network_policy_hash, metadata_hash: hash(options.metadata),
          workspace_digest: request.expected_workspace_digest, trusted_bootstrap_artifact_hash: state.bootstrapHash,
          trusted_runner_artifact_hash: state.runnerHash, boot_evidence_hash: boot.evidence_hash,
          attested_at: state.now, expires_at: new Date(Date.parse(state.now) + 60000).toISOString(),
          claims: Object.fromEntries(['inherited_parent_processes_absent', 'unauthorized_environment_absent',
            'credential_files_absent', 'wallet_signing_material_absent', 'inherited_authority_records_absent',
            'persistent_mounts_absent', 'unauthorized_sockets_absent', 'network_policy_enforced',
            'fresh_fork_identity_verified', 'fresh_session_nonce_verified', 'fresh_entropy_verified',
            'workspace_manifest_verified', 'trusted_runtime_artifacts_verified'].map((key) => [key, true])),
        };
        return { exitCode: 0, stdout: JSON.stringify(statement), stderr: '' };
      }
      const match = /^synthetic-runner --job (\S+) --result (\S+)$/.exec(command);
      if (!match) throw new Error('Synthetic command not allowed');
      const job = JSON.parse(files.get(match[1]));
      const candidate = { type: 'TYPED_RESULT', payload: { answer: 'bounded-result' }, payload_schema: state.resultSchema };
      const result = {
        schema: 'agoragentic.risk-fork.runner-result.v1', status: 'completed',
        ...Object.fromEntries(['job_id', 'job_hash', 'parent_state_hash', 'capsule_hash', 'identity_hash',
          'provider_ref', 'template_id_hash', 'mcp_phase', 'mcp_server_ref', 'tool_name', 'effective_arguments_hash',
          'network_policy_hash', 'operation_hash', 'execution_mode', 'expected_result_schema_hash'].map((key) => [key, job[key]])),
        trusted_runner_artifact_hash: state.runnerHash, commit_candidate: candidate, commit_candidate_hash: hash(candidate),
      };
      files.set(match[2], bytes(result));
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  },
  async setTimeout(timeoutMs) { effect('set-timeout'); options.timeoutMs = timeoutMs; return true; },
  async kill() { effect('kill-instance'); present = false; return true; },
};
class SandboxNotFoundError extends Error {}
class FileNotFoundError extends Error {}
class Sandbox {
  static async create(templateId, input) {
    effect('create', { template: templateId }); template = templateId; options = input; present = true;
    files.clear(); return child;
  }
  static async getInfo(id) {
    effect('observe', { id });
    const mode = config().statusMode;
    if (id !== sandboxId || mode === 'not-found') throw new SandboxNotFoundError();
    if (mode === 'failed') throw new Error('Synthetic observation failure');
    if (mode === 'malformed') return { ...info(), metadata: {} };
    return info();
  }
  static list() {
    effect('list'); let delivered = false;
    return { get hasNext() { return !delivered; }, async nextItems() {
      effect('page'); delivered = true; return present ? [info()] : [];
    }, async close() {} };
  }
  static async kill(id) { effect('kill', { id }); if (id !== sandboxId) throw new Error('Wrong synthetic child'); present = false; return true; }
}
module.exports = { Sandbox, SandboxNotFoundError, FileNotFoundError };
