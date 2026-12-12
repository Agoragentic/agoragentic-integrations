import { createMockMarketplace } from '../mock-marketplace.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const kitDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pythonCommand = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(command, args, options = {}) {
  const timeoutMs = options.timeoutMs || 60000;
  const windowsShell = process.platform === 'win32' && command.endsWith('.cmd');
  const spawnCommand = windowsShell ? (process.env.ComSpec || 'cmd.exe') : command;
  const spawnArgs = windowsShell
    ? ['/d', '/s', '/c', [command, ...args].map((value, index) => {
      const text = String(value);
      return index === 0 || !text.includes(' ') ? text : `"${text.replaceAll('"', '\\"')}"`;
    }).join(' ')]
    : args;
  return new Promise((resolve, reject) => {
    const child = spawn(spawnCommand, spawnArgs, {
      cwd: tempDir,
      env: { ...env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`${command} exited ${code}: ${stderr || stdout}`));
      else resolve({ stdout, stderr });
    });
  });
}

const tempDir = await mkdtemp(path.join(os.tmpdir(), 'agoragentic-starter-'));
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|ComSpec|TEMP|TMP|TMPDIR|LANG|WINDIR)$/i.test(key))),
  HOME: tempDir, USERPROFILE: tempDir, APPDATA: tempDir, LOCALAPPDATA: tempDir,
  PIP_CONFIG_FILE: os.devNull, PYTHONNOUSERSITE: '1',
  npm_config_userconfig: path.join(tempDir, 'empty-user.npmrc'),
  npm_config_globalconfig: path.join(tempDir, 'empty-global.npmrc'),
  npm_config_cache: path.join(tempDir, 'cache')
};

const mock = createMockMarketplace();
try {
  await writeFile(path.join(tempDir, 'package.json'), '{"private":true,"type":"module"}\n');
  await run(npmCommand, ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock',
    '--registry=https://registry.npmjs.org', 'agoragentic@1.7.1', 'agoragentic-os@1.7.1'], { timeoutMs: 120000 });
  for (const name of ['agoragentic', 'agoragentic-os']) {
    const manifest = JSON.parse(await readFile(path.join(tempDir, 'node_modules', name, 'package.json'), 'utf8'));
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, '1.7.1');
  }
  await run(process.execPath, ['node_modules/agoragentic-os/cli.js', '--help'], { timeoutMs: 15000 });
  await run(pythonCommand, ['-m', 'pip', '--isolated', 'install', '--disable-pip-version-check', '--no-input',
    '--no-cache-dir', '--no-deps', '--only-binary=:all:', '--index-url', 'https://pypi.org/simple',
    '--target', 'pydeps', 'agoragentic==1.7.1'], { timeoutMs: 120000 });
  for (const file of ['node-sdk-example.mjs', 'client.mjs', 'python-sdk-example.py']) {
    await cp(path.join(kitDir, file), path.join(tempDir, file));
  }

  env.STARTER_BASE_URL = await mock.start();
  const node = await run(process.execPath, ['node-sdk-example.mjs'], { timeoutMs: 15000 });
  const python = await run(pythonCommand, ['-S', 'python-sdk-example.py'], {
    env: { PYTHONPATH: path.join(tempDir, 'pydeps') }, timeoutMs: 15000
  });
  assert.equal(JSON.parse(python.stdout).sdk, '1.7.1');
  for (const { stdout } of [node, python]) {
    const result = JSON.parse(stdout);
    assert.equal(result.matches, 1);
    assert.equal(result.status, 'success');
    assert.equal(result.cost, 0);
    assert.equal(result.mock, true);
  }
  console.log('PASS anonymous CLI help and npm and PyPI SDK 1.7.1 examples against loopback mock');
} finally {
  if (mock.server.listening) await mock.close();
  await rm(tempDir, { recursive: true, force: true });
}
