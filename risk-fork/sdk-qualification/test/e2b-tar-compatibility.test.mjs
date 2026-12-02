import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const sdkRequire = createRequire(new URL('../package.json', import.meta.url));
const { Template } = sdkRequire('e2b');
const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = sdkRequire('undici');
const e2bRequire = createRequire(sdkRequire.resolve('e2b'));
const tar = e2bRequire('tar');

test('qualification override resolves reviewed tar without changing the SDK', () => {
  assert.equal(e2bRequire('tar/package.json').version, '8.0.5');
  assert.equal(e2bRequire('../package.json').version, '2.64.0');
});

for (const [gzip, uploadStatus, follow] of [
  [true, 200], [false, 200], [true, 503], [true, 200, false], [true, 200, true],
]) {
  test(`real SDK COPY archives (gzip=${gzip}, upload=${uploadStatus}, symlink=${follow})`, {
    skip: follow !== undefined && process.platform === 'win32'
      ? 'symlink fixtures require POSIX; Windows archive tests still run' : false,
  }, async (t) => {
    const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'risk-fork-tar-test-'));
    const context = path.join(root, 'context');
    const spool = path.join(root, 'spool');
    await mkdir(path.join(context, 'nested'), { recursive: true });
    await mkdir(spool);
    await writeFile(path.join(context, 'nested', 'fixture.txt'), 'synthetic archive payload\n');
    await writeFile(path.join(context, '.dockerignore'), 'excluded.txt\n.dockerignore\n');
    await writeFile(path.join(context, 'excluded.txt'), 'must not be uploaded');
    if (follow !== undefined) await symlink('fixture.txt', path.join(context, 'nested', 'link.txt'));
    const savedTemp = Object.fromEntries(['TMPDIR', 'TMP', 'TEMP'].map((key) => [key, process.env[key]]));
    for (const key of Object.keys(savedTemp)) process.env[key] = spool;
    const originalDispatcher = getGlobalDispatcher();
    const mock = new MockAgent();
    mock.disableNetConnect();
    setGlobalDispatcher(mock);
    t.after(async () => {
      setGlobalDispatcher(originalDispatcher);
      await mock.close();
      for (const [key, value] of Object.entries(savedTemp)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    });
    // Replace only the API client boundary. Keep the real SDK file selection,
    // hashing, archive producer and dynamic Undici upload. Unknown API calls or
    // upload hosts fail; no provider credential or real template is used.
    const origin = 'https://risk-fork-sdk-fixture.invalid';
    const api = mock.get(origin);
    const calls = [];
    const ok = (data) => ({ data, response: { ok: true } });
    const client = { api: {
      async POST(route) {
        calls.push(route);
        if (route === '/v3/templates') return ok({
          templateID: 'synthetic-template', buildID: 'synthetic-build', tags: [],
        });
        assert.equal(route, '/v2/templates/{templateID}/builds/{buildID}');
        assert.equal(uploadStatus, 200, 'failed upload must not trigger a build');
        return ok({});
      },
      async GET(route) {
        calls.push(route);
        assert.equal(route, '/templates/{templateID}/files/{hash}');
        return ok({ present: false, url: `${origin}/upload` });
      },
    } };
    let archive;
    api.intercept({ method: 'PUT', path: '/upload' }).reply(async (options) => {
      const chunks = [];
      if (Buffer.isBuffer(options.body)) chunks.push(options.body);
      else for await (const chunk of options.body) chunks.push(Buffer.from(chunk));
      archive = Buffer.concat(chunks);
      const headers = new Headers(options.headers);
      assert.equal(Number(headers.get('content-length')), archive.length);
      assert.equal(headers.has('x-api-key'), false);
      return { statusCode: uploadStatus, data: '' };
    });
    const template = Template({ fileContextPath: context }).copy('**/*', '/fixture', {
      gzip, ...(follow === undefined ? {} : { resolveSymlinks: follow }),
    });
    const operation = template.build(client, { getSignal: () => AbortSignal.timeout(5_000) },
      'synthetic-test', { requestTimeoutMs: 5_000 });
    if (uploadStatus === 200) {
      assert.equal((await operation).buildId, 'synthetic-build');
    } else {
      await assert.rejects(operation, /Failed to upload file/);
    }
    mock.assertNoPendingInterceptors();
    assert.deepEqual(calls, ['/v3/templates', '/templates/{templateID}/files/{hash}',
      ...(uploadStatus === 200 ? ['/v2/templates/{templateID}/builds/{buildID}'] : [])]);
    assert.ok(archive?.length > 0, 'actual SDK archive producer must run');
    assert.equal(archive[0] === 0x1f && archive[1] === 0x8b, gzip);
    const archivePath = path.join(root, 'observed.tar');
    await writeFile(archivePath, archive);
    const entries = [];
    await tar.t({ file: archivePath, onReadEntry(entry) {
      entries.push({ path: entry.path, type: entry.type });
    } });
    assert.deepEqual(entries.filter((entry) => entry.type === 'File').sort((a, b) => a.path.localeCompare(b.path)), [
      { path: 'nested/fixture.txt', type: 'File' },
      ...(follow === true ? [{ path: 'nested/link.txt', type: 'File' }] : []),
    ]);
    assert.deepEqual(entries.filter((entry) => entry.type === 'SymbolicLink'),
      follow === false ? [{ path: 'nested/link.txt', type: 'SymbolicLink' }] : []);
    const extracted = path.join(root, 'extracted');
    await mkdir(extracted);
    await tar.x({ file: archivePath, cwd: extracted });
    assert.equal(await readFile(path.join(extracted, 'nested', 'fixture.txt'), 'utf8'),
      'synthetic archive payload\n');
    assert.deepEqual(await readdir(spool), [], 'SDK spool must be removed after success or failure');
    assert.equal(await readFile(path.join(context, 'excluded.txt'), 'utf8'), 'must not be uploaded');
  });
}
