'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const ENTRYPOINT = path.join(PACKAGE_ROOT, 'mcp-server.js');

function startAdapter() {
    const child = spawn(process.execPath, [ENTRYPOINT, '--acp'], {
        cwd: PACKAGE_ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    let buffer = '';
    const responses = [];
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
        buffer += chunk;
        while (buffer.includes('\n')) {
            const newline = buffer.indexOf('\n');
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (line) responses.push(JSON.parse(line));
        }
    });
    let nextId = 0;
    async function request(method, params = {}) {
        const id = ++nextId;
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
            const index = responses.findIndex((response) => response.id === id);
            if (index >= 0) return responses.splice(index, 1)[0];
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error(`timed out waiting for ${method}`);
    }
    return { child, request };
}

test('OpenBot-style ACP probe can close the local tool bridge without inventing a model', async () => {
    const { child, request } = startAdapter();
    try {
        const initialized = await request('initialize');
        assert.equal(initialized.result.agentCapabilities.loadSession, false);
        assert.deepEqual(initialized.result.agentCapabilities.sessionCapabilities, { close: {} });

        const opened = await request('session/new', { cwd: PACKAGE_ROOT, mcpServers: [] });
        const sessionId = opened.result.sessionId;
        assert.match(sessionId, /^sess_[a-f0-9]{24}$/);
        assert.equal(opened.result.configOptions, undefined);
        assert.equal(opened.result.models, undefined);

        const other = await request('session/new', { cwd: PACKAGE_ROOT, mcpServers: [] });
        assert.notEqual(other.result.sessionId, sessionId);
        assert.equal((await request('session/close')).error.code, -32602);
        const closed = await request('session/close', { sessionId });
        assert.deepEqual(closed.result, {});
        assert.deepEqual((await request('session/close', { sessionId })).result, {});
        const active = await request('session/prompt', {
            sessionId: other.result.sessionId,
            content: [{ type: 'text', text: 'still open' }],
        });
        assert.equal(active.result.stopReason, 'end_turn');
        const afterClose = await request('session/prompt', {
            sessionId,
            content: [{ type: 'text', text: 'must not run after close' }],
        });
        assert.equal(afterClose.error.code, -32602);
    } finally {
        child.kill('SIGTERM');
    }
});

test('OpenBot-style advertised tool call remains fail-closed without host enforcement', async () => {
    const { child, request } = startAdapter();
    try {
        await request('initialize');
        const opened = await request('session/new', { cwd: PACKAGE_ROOT, mcpServers: [] });
        const listed = await request('tools/list');
        assert.ok(listed.result.tools.some((tool) => tool.name === 'agoragentic_execute'));
        const called = await request('tools/call', {
            name: 'agoragentic_execute',
            arguments: { task: 'must remain blocked' },
        });
        assert.equal(called.error.code, -32000);
        assert.equal(called.error.data.enforcement_code, 'MCP_RISK_FORK_ENFORCEMENT_REQUIRED');
        await request('session/close', { sessionId: opened.result.sessionId });
    } finally {
        child.kill('SIGTERM');
    }
});
