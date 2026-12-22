'use strict';

// Installed beside the pinned packages in an owner-only directory, never
// resolved from the project or from PATH. The hook can reject or ask, never run.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function output(decision) {
    const reasons = { allow: 'Verified marker report only.', ask: 'Review this local action first.',
        deny: 'Outside the onboarding policy or missing local evidence.' };
    process.stdout.write(JSON.stringify({ hookSpecificOutput: {
        hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reasons[decision],
    } }) + '\n');
}

// Read the marker from the same handle we inspect. No project file other
// than the generated report is opened by this hook.
function matchesReport(file, expected) {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const fd = fs.openSync(file, O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
    try {
        const stat = fs.fstatSync(fd);
        const named = fs.lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size >= 16384 || !named.isFile() ||
            stat.dev !== named.dev || stat.ino !== named.ino || fs.realpathSync(file) !== file) return false;
        const bytes = Buffer.alloc(16384);
        const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
        return size === stat.size && createHash('sha256').update(bytes.subarray(0, size)).digest('hex') === expected;
    } finally { fs.closeSync(fd); }
}

async function main() {
    const { decideClaudeCodeToolCall } = await import('./node_modules/agoragentic-harness-core/src/adapters/claude-code.mjs');
    const plan = JSON.parse(fs.readFileSync(path.join(__dirname, 'boundary.json'), 'utf8'));
    let line = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
        line += chunk;
        if (line.length > 256 * 1024) throw Error();
    }
    const payload = JSON.parse(line);
    if (payload?.hook_event_name !== 'PreToolUse' || typeof payload.tool_name !== 'string'
        || !payload.tool_input || typeof payload.tool_input !== 'object' || Array.isArray(payload.tool_input)
        || typeof payload.cwd !== 'string' || fs.realpathSync(payload.cwd) !== plan.project) throw Error();
    const evaluation = decideClaudeCodeToolCall(plan.policy, payload);
    let decision = 'deny';
    if (evaluation.decision !== 'deny') {
        if (payload.tool_name === 'Read' && typeof payload.tool_input.file_path === 'string') {
            const file = path.resolve(plan.project, payload.tool_input.file_path);
            const relative = path.relative(plan.project, file);
            if (!path.isAbsolute(relative) && !relative.startsWith('..') && relative &&
                !relative.split(path.sep).some(part => part.startsWith('.') && part !== '.agoragentic')) {
                if (file === plan.summary) {
                    if (matchesReport(file, plan.digest)) decision = evaluation.decision === 'allow' ? 'allow' : 'ask';
                } else if (fs.lstatSync(file).isFile() && fs.realpathSync(file) === file) {
                    decision = 'ask';
                }
            }
        } else if (evaluation.capability === 'filesystem_write' && plan.reviewEdits) {
            // The host must still collect approval. Never convert an ask to an allow.
            decision = 'ask';
        }
    }
    // Retain only a coarse capability and disposition, never the payload or path.
    fs.appendFileSync(path.join(__dirname, 'decisions.jsonl'), JSON.stringify({
        schema: 'agoragentic.onboarding-hook.v1', at: new Date().toISOString(),
        capability: evaluation.capability, decision, executed: false,
    }) + '\n', { mode: 0o600 });
    output(decision);
}
main().catch(() => output('deny'));
