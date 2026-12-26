'use strict';

const http = require('node:http');

// Never echo arbitrary response text from the local service.
function denied(status, parts, bytes) {
  const err = Error('Family operation denied (' + status + ')');
  if (status === 400 && bytes <= 512) {
    try {
      const code = JSON.parse(Buffer.concat(parts).toString('utf8')).error;
      if (['stale_revision', 'writer_fenced', 'commit_unconfirmed', 'witness_unconfirmed'].includes(code)) {
        err.code = code;
        err.message += ' ' + code;
      }
    } catch { /* Keep the status-only error. */ }
  }
  return err;
}

/** A scoped Triptych OS client. Supply only the role token for the intended caller. */
function createFamilyClient({ token, port = 47831 } = {}) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(token) ||
      !Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error('A private family token and a valid loopback port are required');
  }
  function path(rootId) {
    if (typeof rootId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(rootId)) {
      throw Error('Invalid family ID');
    }
    return '/v1/families/' + rootId;
  }
  function call(route, data) {
    return new Promise((resolve, reject) => {
      const body = data ? JSON.stringify(data) : undefined;
      const req = http.request({ hostname: '127.0.0.1', port, path: route, agent: false,
        method: data ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      }, res => {
        let bytes = 0;
        const parts = [];
        res.on('error', reject);
        res.on('data', part => {
          bytes += part.length;
          if (bytes > 2097152) res.destroy(Error('Family response too large'));
          else parts.push(part);
        });
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(denied(res.statusCode, parts, bytes));
          try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); }
          catch { reject(Error('Invalid family response')); }
        });
      });
      // One absolute deadline including the response body, also on Node 16.0.
      const timer = setTimeout(() => req.destroy(Error('Family request timed out')), 15000);
      req.once('close', () => clearTimeout(timer));
      req.on('error', reject);
      req.end(body);
    });
  }
  return Object.freeze({
    capabilities: () => call('/v1/capabilities'),
    list: () => call('/v1/families'),
    inspect: rootId => call(path(rootId)),
    control(rootId, target, action, review) {
      const body = { target, action };
      // Emergency revoke must work even if the reviewed state is obsolete.
      if (action !== 'revoke' && review !== undefined) {
        const { expectedRevision, expectedWriter } = review;
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
          throw new TypeError('Expected a positive, safe family revision');
        }
        body.expectedRevision = expectedRevision;
        if (expectedWriter !== undefined) {
          if (typeof expectedWriter !== 'string' ||
              !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(expectedWriter)) {
            throw new TypeError('Expected a family writer epoch');
          }
          body.expectedWriter = expectedWriter;
        }
      }
      return call(path(rootId) + '/actions', body);
    },
    propose: (rootId, revision, proposal) => call(path(rootId) + '/proposals', { revision, proposal }),
  });
}

module.exports = { createFamilyClient };
