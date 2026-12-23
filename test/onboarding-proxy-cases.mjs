import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';

const require = createRequire(import.meta.url);

// Capture the real installer's child boundary without making a network request.
// Use a fresh process environment object so developer proxy settings never reach fixtures.
async function probe(t, env, { offline = false, hook = false, stderr = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'onboard-proxy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = require('node:child_process');
  const original = child.spawnSync;
  const toolsPath = require.resolve('../sdk/node/onboarding-tools.js');
  const cached = require.cache[toolsPath];
  const prior = process.env;
  const calls = [];
  try {
    process.env = { SystemRoot: prior.SystemRoot, LOCALAPPDATA: dir, ...env };
    child.spawnSync = (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 1, stderr };
    };
    delete require.cache[toolsPath];
    const tools = require(toolsPath);
    let error;
    try {
      if (hook) tools.verifyHook(dir, dir, join(dir, 'WORKSPACE.md'));
      else await tools.prepare({ dir, offline });
    } catch (failure) { error = failure; }
    assert.equal(error?.code, 'onboard_verification_failed');
    assert.equal(error.exitCode, 2);
    return { calls, message: error.message };
  } finally {
    process.env = prior;
    child.spawnSync = original;
    delete require.cache[toolsPath];
    if (cached) require.cache[toolsPath] = cached;
  }
}

test('online npm alone gets an approved proxy origin with no parent credentials or workspace config', async t => {
  const sentinel = 'fixture-private-value';
  const env = {
    HTTPS_PROXY: 'http://proxy.example:8000/', HTTP_PROXY: 'http://fallback.example:9000',
    NO_PROXY: 'localhost,127.0.0.1,.invalid', ALL_PROXY: sentinel, NODE_OPTIONS: sentinel,
    npm_config_https_proxy: sentinel, npm_config_userconfig: sentinel, npm_config_registry: sentinel,
    npm_config_strict_ssl: 'false', NPM_TOKEN: sentinel, AGORAGENTIC_API_KEY: sentinel,
    NODE_EXTRA_CA_CERTS: sentinel, NODE_TLS_REJECT_UNAUTHORIZED: '0',
  };
  const { calls, message } = await probe(t, env, { stderr: 'npm error code EAI_AGAIN\n' + sentinel });
  assert.equal(calls.length, 1);
  const { command, args, options } = calls[0];
  assert.equal(command, process.execPath);
  assert.equal(basename(args[0]), 'npm-cli.js');
  assert.equal(args[1], 'ci');
  assert.equal(options.shell, false);
  assert.equal(options.env.HTTPS_PROXY, 'http://proxy.example:8000');
  assert.equal(options.env.NO_PROXY, env.NO_PROXY);
  assert.equal(options.env.HTTP_PROXY, undefined);
  assert.equal(options.env.ALL_PROXY, undefined);
  for (const key of ['TMP','TEMP','TMPDIR']) assert.equal(options.env[key], options.cwd);
  const expected = ['HOME','PATH','USERPROFILE','TMP','TEMP','TMPDIR','HTTPS_PROXY','NO_PROXY'];
  if (process.platform === 'win32') expected.push('SystemRoot');
  assert.deepEqual(Object.keys(options.env).sort(), expected.sort());
  assert.ok(args.includes('--registry=https://registry.npmjs.org/'));
  assert.ok(args.includes('--no-update-notifier'));
  assert.ok(args.includes('--ignore-scripts') && args.includes('--no-bin-links'));
  assert.equal(args[args.indexOf('--userconfig') + 1], join(options.cwd, 'empty.npmrc'));
  assert.equal(args[args.indexOf('--globalconfig') + 1], join(options.cwd, 'global.npmrc'));
  assert.ok(!args.join(' ').includes('proxy.example'));
  assert.match(message, /HTTPS_PROXY/);
  assert.doesNotMatch(message, /fixture-private-value|proxy\.example/);
  assert.ok(!JSON.stringify(calls).includes(sentinel));
  for (const flags of [{ offline: true }, { hook: true }]) {
    const { calls: isolated } = await probe(t, env, flags);
    assert.equal(isolated.length, 1);
    assert.ok(!Object.keys(isolated[0].options.env).some(k => /proxy/i.test(k)));
  }
});

test('lowercase and HTTP fallback, direct installs and npm-only settings stay separate', async t => {
  for (const key of ['HTTPS_PROXY','https_proxy','HTTP_PROXY','http_proxy']) {
    const { calls } = await probe(t, { [key]: 'https://proxy.example:8080', no_proxy: 'registry.npmjs.org' });
    assert.equal(calls[0].options.env.HTTPS_PROXY, 'https://proxy.example:8080');
    assert.equal(calls[0].options.env.NO_PROXY, 'registry.npmjs.org');
  }
  const preferred = await probe(t, { https_proxy: 'https://proxy.example:8080', HTTP_PROXY: 'http://user:private@fixture.invalid' });
  assert.equal(preferred.calls[0].options.env.HTTPS_PROXY, 'https://proxy.example:8080');
  assert.doesNotMatch(JSON.stringify(preferred), /private|fixture\.invalid/);
  const { calls } = await probe(t, { npm_config_proxy: 'http://workspace.invalid', npm_config_https_proxy: 'http://workspace.invalid' });
  assert.equal(calls[0].options.env.HTTPS_PROXY, undefined);
  assert.equal(calls[0].options.env.NO_PROXY, undefined);
});

test('reject unsupported proxy values before npm without exposing them or falling back to direct access', async t => {
  for (const value of ['http://user:private@proxy.invalid', 'http://@proxy.invalid', 'https://proxy.invalid/token',
    'http://proxy.invalid?token=private', 'http://proxy.invalid#private', 'socks://proxy.invalid', 'http://proxy.invalid:99999',
    'http://proxy.invalid\\private', 'https://proxy.invalid/a/..', 'https://proxy.invalid\n', 'invalid', 'http:///proxy.invalid']) {
    const result = await probe(t, { HTTPS_PROXY: value, HTTP_PROXY: 'http://fallback.invalid' });
    assert.equal(result.calls.length, 0);
    assert.match(result.message, /proxy/i);
    assert.doesNotMatch(result.message, /private|proxy\.invalid|fallback\.invalid/);
  }
  const unsafe = await probe(t, { HTTPS_PROXY: 'http://proxy.invalid', NO_PROXY: 'user:private@private' });
  assert.equal(unsafe.calls.length, 0);
  assert.doesNotMatch(unsafe.message, /private/);
  const cached = await probe(t, { HTTPS_PROXY: 'http://user:private@proxy.invalid' }, { offline: true });
  assert.ok(cached.calls[0].args.includes('--offline'));
  assert.doesNotMatch(cached.message, /private/);
});

test('conflicting proxy settings stop before npm without echoing either value', async t => {
  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']) {
    const base = key === 'NO_PROXY' ? { HTTPS_PROXY: 'http://proxy.invalid' } : {};
    const value = key === 'NO_PROXY' ? 'one.invalid' : 'http://one.invalid';
    const both = { ...base, [key]: value, [key.toLowerCase()]: value };
    assert.equal((await probe(t, both)).calls.length, 1);
    const conflict = await probe(t, { ...both, [key]: value.replace('one', 'two') });
    assert.equal(conflict.calls.length, 0);
    assert.match(conflict.message, /consistent value/);
    assert.doesNotMatch(conflict.message, /one\.invalid|two\.invalid/);
  }
});

test('installation failures give fixed recovery guidance and never echo registry output', async t => {
  for (const [code, expected, offline] of [
    ['ENOTCACHED', /cache.*online/i, true], ['E407', /proxy/i, false],
    ['EINTEGRITY', /integrity/i, false], ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', /certificate/i, false],
    ['ECONNRESET', /HTTPS_PROXY/, false], ['ETIMEDOUT', /HTTPS_PROXY/, false],
  ]) {
    const { message } = await probe(t, {}, { offline, stderr: 'npm ERR! code ' + code + '\nprivate fixture' });
    assert.match(message, expected);
    assert.doesNotMatch(message, /private fixture/);
  }
});
