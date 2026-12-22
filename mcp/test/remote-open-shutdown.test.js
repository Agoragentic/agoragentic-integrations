'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { writeSync } = require('node:fs');
const path = require('node:path');

// Run each adapter in its own process because it installs signal handlers
// and exits after the in-flight connection and its cleanup have settled.
async function exercise(mode, failClose) {
    const api = require('../mcp-server.js');
    const observed = { signalled: false, phases: [], closes: 0, fallbacks: 0 };
    process.once('exit', () => writeSync(2, 'RESULT ' + JSON.stringify(observed) + '\n'));

    function clean(request, result) {
        const ref = 'test:open-shutdown';
        return {
            schema: api.MCP_ENFORCEMENT_SCHEMAS.cleanImportedResult,
            request_id: request.request_id,
            request_hash: request.request_hash,
            phase: request.phase,
            clean_imported: true,
            authority_granted: false,
            evidence_ref: ref,
            evidence_hash: api.computeMcpCleanImportEvidenceHash(request.request_hash, result, ref),
            result,
        };
    }

    const enforcementBoundary = api.createMcpEnforcementBoundary({
        async openSession(request) {
            observed.phases.push(request.phase);
            const discovery = clean(request, {
                protocol_version: api.MCP_V2_PROTOCOL_VERSION,
                stateless: true,
                capabilities: { tools: true, resources: true, prompts: true },
            });
            // In-process delivery keeps the exact interruption point portable.
            if (mode !== 'client') observed.signalled = process.emit('SIGTERM');
            return {
                schema: api.MCP_ENFORCEMENT_SCHEMAS.hostSession,
                discovery,
                async request(next) {
                    observed.phases.push(next.phase);
                    return clean(next, { tools: [] });
                },
                async close() {
                    observed.closes++;
                    if (failClose) throw new Error('synthetic close failure');
                },
            };
        },
        async executeFallback() {
            observed.fallbacks++;
            throw new Error('unexpected fallback');
        },
    });

    if (mode === 'client') {
        // A public caller cannot turn off the preflight with options or extra arguments.
        await assert.rejects(api.connectRemoteClient({ enforcementBoundary, isShuttingDown: true }));
        const session = await api.connectRemoteClient({ enforcementBoundary }, () => true);
        await session.close();
        return;
    }
    const run = mode === 'relay' ? api.runMcpRelay : api.runAcpAdapter;
    await run({ enforcementBoundary });
}

function launch(mode, failClose) {
    return new Promise((resolve, reject) => {
        const args = [__filename, 'fixture', mode, failClose ? 'fail' : 'ok'];
        const child = spawn(process.execPath, args, {
            cwd: path.resolve(__dirname, '..'),
            env: {
                SystemRoot: process.env.SystemRoot,
                NODE_PATH: process.env.NODE_PATH,
                AGORAGENTIC_MCP_URL: 'https://fixture.invalid/rpc',
            },
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stderr = '';
        let stdout = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
        child.on('error', reject);
        child.stderr.on('data', (b) => { stderr += b; });
        child.stdout.on('data', (b) => { stdout += b; });
        child.once('close', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal, stdout, stderr });
        });
        if (mode === 'acp') {
            child.stdin.end(JSON.stringify({
                jsonrpc: '2.0', method: 'tools/call', id: 1,
                params: { name: 'agoragentic_execute', arguments: {} },
            }) + '\n');
        }
    });
}

if (process.argv[2] === 'fixture') {
    exercise(process.argv[3], process.argv[4] === 'fail').catch((error) => {
        writeSync(2, String(error) + '\n');
        // Let the adapter's shutdown handler report a failed close and exit.
        process.exitCode = 2;
    });
} else {
    const { test } = require('node:test');
    for (const mode of ['client', 'relay', 'acp']) {
        for (const failClose of mode === 'client' ? [false] : [false, true]) {
            test(mode + ' discovery during shutdown, close fails = ' + failClose, async () => {
                const { code, signal, stdout, stderr } = await launch(mode, failClose);
                assert.equal(signal, null, stderr);
                assert.equal(code, failClose ? 1 : 0, stderr);
                assert.equal(stdout, '');
                if (failClose) assert.match(stderr, /shutdown failed: Error: synthetic close failure/);
                const lines = stderr.split(/\r?\n/).filter((line) => line.startsWith('RESULT '));
                assert.equal(lines.length, 1, stderr);
                assert.deepEqual(JSON.parse(lines[0].slice(7)), {
                    signalled: mode !== 'client',
                    phases: mode === 'client' ? ['server/discover', 'tools/list'] : ['server/discover'],
                    closes: 1,
                    fallbacks: 0,
                });
            });
        }
    }
}
