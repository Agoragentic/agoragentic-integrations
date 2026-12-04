'use strict';
const fs = require('node:fs');
const root = '/tmp/risk-fork-managed-sdk-cleanup';
const statePath = root + '/state.json';
function withPrivateFile(path, flags, callback) {
  const noFollow = fs.constants.O_NOFOLLOW;
  if (!Number.isInteger(noFollow) || typeof process.getuid !== 'function') {
    throw new Error('Synthetic SDK requires Linux no-follow file access');
  }
  let fd;
  try {
    // The harness pre-creates both files. Never create or follow a replacement.
    fd = fs.openSync(path, flags | noFollow | fs.constants.O_NONBLOCK, 0o600);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw new Error('Synthetic SDK fixture file is not private and owned');
    }
    return callback(fd);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function writeAll(fd, value, position = null) {
  const bytes = Buffer.from(value);
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset,
      position === null ? null : position + offset);
    if (written <= 0) throw new Error('Synthetic SDK fixture write made no progress');
    offset += written;
  }
}
const read = () => withPrivateFile(statePath,
  fs.constants.O_RDONLY, (fd) => JSON.parse(fs.readFileSync(fd, 'utf8')));
const effect = (kind, request, extra = {}) => {
  if (!Number.isInteger(request.requestTimeoutMs) || request.requestTimeoutMs < 1) {
    throw new Error('Synthetic SDK requires a positive bounded deadline');
  }
  withPrivateFile(root + '/effects.jsonl', fs.constants.O_WRONLY | fs.constants.O_APPEND,
    (fd) => writeAll(fd, JSON.stringify({
      kind, pid: process.pid, timeout_ms: request.requestTimeoutMs, ...extra,
    }) + '\n'));
};
class SandboxNotFoundError extends Error {}
class Sandbox {
  static async create() { throw new Error('This synthetic SDK never allocates'); }
  static async getInfo(id, options) {
    effect('observe', options, { id });
    const item = read().items.find((candidate) => candidate.sandboxId === id);
    if (!item) throw new SandboxNotFoundError('Synthetic sandbox absent');
    return item;
  }
  static list(options) {
    effect('list', options, { query: options.query });
    let page = 0;
    return {
      get hasNext() { return page < read().pages; },
      async nextItems(request) {
        effect('page', request, { page: ++page });
        return read().items;
      },
      async close() { /* No transport or provider exists. */ },
    };
  }
  static async kill(id, options) {
    effect('kill', options, { id });
    const state = read();
    state.items = state.items.filter((item) => item.sandboxId !== id);
    withPrivateFile(statePath, fs.constants.O_RDWR, (fd) => {
      fs.ftruncateSync(fd, 0);
      writeAll(fd, JSON.stringify(state), 0);
    });
    return true;
  }
}
module.exports = { Sandbox, SandboxNotFoundError };
