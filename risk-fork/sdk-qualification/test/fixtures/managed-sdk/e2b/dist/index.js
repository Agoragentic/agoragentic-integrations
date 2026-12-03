'use strict';
const fs = require('node:fs');
const root = '/tmp/risk-fork-managed-sdk-cleanup';
const statePath = root + '/state.json';
const read = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const effect = (kind, request, extra = {}) => {
  if (!Number.isInteger(request.requestTimeoutMs) || request.requestTimeoutMs < 1) {
    throw new Error('Synthetic SDK requires a positive bounded deadline');
  }
  fs.appendFileSync(root + '/effects.jsonl', JSON.stringify({
    kind, pid: process.pid, timeout_ms: request.requestTimeoutMs, ...extra,
  }) + '\n');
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
    fs.writeFileSync(statePath, JSON.stringify(state));
    return true;
  }
}
module.exports = { Sandbox, SandboxNotFoundError };
