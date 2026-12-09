import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

// This is an offline acquisition boundary, not repository authentication or a
// release approval. Only literal, locally available object IDs are accepted.
export async function acquireStandaloneCheckout({ checkout, commit, canonicalBytes, canonicalPath }) {
  if (!path.isAbsolute(checkout) || !/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error('Standalone acquisition requires an absolute checkout and full lowercase commit SHA');
  }
  const root = path.resolve(checkout);
  const samePath = (left, right) => process.platform === 'win32'
    ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
    : path.resolve(left) === path.resolve(right);
  if (!(await lstat(root)).isDirectory() || !samePath(root, await realpath(root))) {
    throw new Error('Standalone checkout must be a real canonical directory');
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  // Node's Windows os.devNull is a device namespace path Git cannot open.
  const gitNull = process.platform === 'win32' ? 'NUL' : '/dev/null';
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitNull,
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
  });
  function git(args, input) {
    const result = spawnSync('git', [
      '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
      '-c', 'protocol.allow=never', '-c', `core.hooksPath=${gitNull}`, ...args,
    ], { cwd: root, env, input, shell: false, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
    if (result.error || result.status !== 0) {
      // Do not echo local config, paths, credentials or object contents on failure.
      throw new Error('Standalone offline Git inspection failed');
    }
    return result.stdout;
  }
  function text(args) { return git(args).toString('utf8').trim(); }
  if (!samePath(text(['rev-parse', '--show-toplevel']), root)) {
    throw new Error('Standalone checkout must be the Git worktree root');
  }
  if (text(['rev-parse', '--verify', 'HEAD']) !== commit
    || text(['cat-file', '-t', commit]) !== 'commit') {
    throw new Error('Standalone checkout HEAD does not match the exact requested commit');
  }
  const tree = text(['rev-parse', '--verify', `${commit}^{tree}`]);
  if (!/^[a-f0-9]{40}$/.test(tree)) throw new Error('Standalone tree identity is invalid');
  const entries = git(['ls-tree', '-r', '-z', commit]).toString('utf8').split('\0').filter(Boolean).map((line) => {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(line);
    if (!match || !canonicalPath(match[3])) {
      throw new Error('Standalone tree contains a non-regular or noncanonical entry');
    }
    return { mode: match[1], oid: match[2], path: match[3] };
  });
  if (entries.length === 0 || entries.length > 2000
    || new Set(entries.map((entry) => entry.path.toLowerCase())).size !== entries.length) {
    throw new Error('Standalone tree inventory is empty, oversized or aliased');
  }
  const expectedIndex = entries.map((entry) => `${entry.mode} ${entry.oid} 0\t${entry.path}`).sort();
  function assertIndexAndHead() {
    if (text(['rev-parse', '--verify', 'HEAD']) !== commit) {
      throw new Error('Standalone checkout HEAD changed during acquisition');
    }
    const index = git(['ls-files', '--stage', '-z']).toString('utf8').split('\0').filter(Boolean).sort();
    if (JSON.stringify(index) !== JSON.stringify(expectedIndex)
      || git(['ls-files', '--others', '-z']).length !== 0) {
      throw new Error('Standalone checkout has staged or untracked files (including ignored files)');
    }
  }
  assertIndexAndHead();

  // Batch immutable objects once; verify each Git object digest independently.
  // No checkout filters, hooks, lazy fetch, mutable ref reads or source execution.
  const batch = git(['cat-file', '--batch'], `${entries.map((entry) => entry.oid).join('\n')}\n`);
  const blobs = new Map();
  let offset = 0;
  for (const entry of entries) {
    const end = batch.indexOf(0x0a, offset);
    if (end < 0) throw new Error('Standalone object batch is truncated');
    const header = /^([a-f0-9]{40}) blob ([0-9]+)$/.exec(batch.subarray(offset, end).toString('ascii'));
    const size = header && Number(header[2]);
    if (!header || header[1] !== entry.oid || !Number.isSafeInteger(size) || size > 16 * 1024 * 1024) {
      throw new Error('Standalone object batch identity or size mismatch');
    }
    const bytes = batch.subarray(end + 1, end + 1 + size);
    offset = end + 2 + size;
    const hash = createHash('sha1').update(`blob ${size}\0`).update(bytes).digest('hex');
    if (bytes.length !== size || batch[offset - 1] !== 0x0a || hash !== entry.oid) {
      throw new Error('Standalone object bytes do not match the pinned Git blob');
    }
    blobs.set(entry.path, Buffer.from(bytes));
  }
  if (offset !== batch.length) throw new Error('Standalone object batch has unexpected trailing bytes');

  async function assertClean() {
    if (!samePath(root, await realpath(root))) throw new Error('Standalone checkout root changed');
    assertIndexAndHead();
    for (const entry of entries) {
      let current = root;
      const segments = entry.path.split('/');
      for (const [index, segment] of segments.entries()) {
        current = path.join(current, segment);
        const info = await lstat(current);
        if (info.isSymbolicLink() || !samePath(current, await realpath(current))
          || (index === segments.length - 1 ? !info.isFile() : !info.isDirectory())) {
          throw new Error('Standalone checkout contains a linked or non-regular path');
        }
        if (index === segments.length - 1 && (info.size > 16 * 1024 * 1024
          || (process.platform !== 'win32' && ((info.mode & 0o111) !== 0) !== (entry.mode === '100755')))) {
          throw new Error('Standalone checkout file size or executable mode drifted');
        }
      }
      const actual = await readFile(current);
      const expected = blobs.get(entry.path);
      if (!actual.equals(expected)) {
        let equivalent = false;
        try { equivalent = canonicalBytes(actual, entry.path).equals(canonicalBytes(expected, entry.path)); } catch { /* binary drift */ }
        if (!equivalent) throw new Error(`Standalone checkout has dirty tracked bytes: ${entry.path}`);
      }
    }
    assertIndexAndHead();
  }
  await assertClean();
  const packageBytes = blobs.get('risk-fork/package.json');
  const pkg = packageBytes && JSON.parse(packageBytes.toString('utf8'));
  if (pkg?.name !== '@agoragentic/risk-fork' || pkg?.version !== '0.1.0-alpha.1'
    || pkg?.repository?.url !== 'git+https://github.com/Agoragentic/risk-fork.git'
    || pkg?.repository?.directory !== 'risk-fork') {
    throw new Error('Standalone Risk Fork package identity does not match the source contract');
  }
  return {
    blobs, assertClean,
    provenance: {
      commit, tree,
      repository_claim: 'Agoragentic/risk-fork',
      remote_provenance_verified: false,
      excluded_package_metadata: {
        path: 'risk-fork/package.json',
        sha256: `sha256:${createHash('sha256').update(packageBytes).digest('hex')}`,
        pg: pkg.dependencies?.pg ?? null,
        used_for_dependency_resolution: false,
      },
    },
  };
}
