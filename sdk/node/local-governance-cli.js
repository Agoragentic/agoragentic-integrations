'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const localGovernance = require('./local-governance');

// Only the two fixed in-memory fixtures run here. Never accept a user command,
// read the caller's policy or store receipts in the caller's project.
async function demo() {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agoragentic-demo-'));
    try {
        const policy = localGovernance.createDefaultPolicy();
        policy.actions['note.trim'] = { decision: 'allow' };
        policy.actions['note.publish'] = { decision: 'ask' };
        let published = false;
        const trim = localGovernance.govern(value => value.trim(), { cwd, policy, action: 'note.trim' });
        const publish = localGovernance.govern(() => { published = true; }, { cwd, policy, action: 'note.publish' });
        const note = await trim('  Review the release notes.  ');
        try {
            await publish(note);
        } catch (error) {
            if (error.code !== 'explicit_approval_required') throw error;
        }
        const directory = path.join(cwd, '.agoragentic', 'receipts');
        const receipts = fs.readdirSync(directory).sort().map(name =>
            JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')));
        const completed = receipts.find(item => item.action === 'note.trim');
        const stopped = receipts.find(item => item.action === 'note.publish');
        if (published || receipts.length !== 2 || completed?.outcome !== 'completed'
            || stopped?.outcome !== 'not_executed' || stopped.decision.reason !== 'explicit_approval_required') {
            throw new Error('Local governance demo failed to verify the two decisions.');
        }
        return {
            mode: 'local_demo', note, published,
            summary: 'Trimmed the note locally. Publishing stopped because the owner has not approved it.',
            receipts: [completed, stopped],
            next: 'Review the receipts above. Run agoragentic init to preview a policy for your own project.',
        };
    } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
    }
}

function usageError(message) {
    return Object.assign(new Error(message), { code: 'usage_error', exitCode: 2 });
}

async function runLocal(parsed, argv, env, runtime) {
    const { flags, positionals: [command, ...args] } = parsed;
    if (command === 'demo') {
        if (args.length || Object.keys(flags).some(key => key !== 'json')) {
            throw usageError('Use agoragentic demo [--json] without other flags or inputs.');
        }
        return demo();
    }
    if (flags.policy !== undefined && (typeof flags.policy !== 'string' || !flags.policy.trim())) {
        throw usageError('Provide a project policy path after --policy.');
    }
    if (command === 'init') return commandInit(flags, runtime);
    if (command === 'adapters') return commandAdapters(runtime);
    const separator = argv.indexOf('--');
    if (command !== 'run' || separator < 0 || !args.length || args.length !== argv.length - separator - 1) {
        throw usageError('The run command requires "--" immediately before the existing command.');
    }
    return commandRun(args, flags, env, runtime);
}

function commandInit(flags, runtime = {}) {
    return localGovernance.initializeProject({
        cwd: runtimeCwd(runtime),
        policyPath: flags.policy || localGovernance.DEFAULT_POLICY_FILE,
        write: flags.yes === true,
        force: flags.force === true,
    });
}

function commandAdapters(runtime = {}) {
    return {
        schema: 'agoragentic.adapter-detection.v1',
        adapters: localGovernance.detectAdapters(runtimeCwd(runtime)),
        note: 'Detection proves only local project markers. It does not prove host activation, provider execution, deployment, payment, or settlement.',
    };
}

async function commandRun(positionals, flags, env, runtime = {}) {
    const result = await localGovernance.runGovernedCommand(
        positionals[0],
        positionals.slice(1),
        {
            cwd: runtimeCwd(runtime),
            policy: flags.policy || localGovernance.DEFAULT_POLICY_FILE,
            approved: flags.yes === true,
            env,
            spawn: runtime.spawn,
            stdio: flags.json === true ? ['inherit', 'ignore', 'ignore'] : runtime.stdio,
            now: runtime.now,
            randomUUID: runtime.randomUUID,
        }
    );
    const publicResult = {
        exit_code: result.exit_code,
        signal: result.signal,
        receipt: result.receipt,
    };
    if (result.error) {
        const err = new Error(`Governed command failed to start: ${result.error.message}`);
        err.code = 'local_process_start_failed';
        err.exitCode = 1;
        err.response = publicResult;
        throw err;
    }
    if (result.exit_code !== 0) {
        const err = new Error(`Governed command exited with status ${result.exit_code}.`);
        err.code = 'local_process_failed';
        err.exitCode = Number.isInteger(result.exit_code) && result.exit_code > 0 ? result.exit_code : 1;
        err.response = publicResult;
        throw err;
    }
    return publicResult;
}

function runtimeCwd(runtime) {
    if (typeof runtime.cwd === 'function') return runtime.cwd();
    return runtime.cwd || process.cwd();
}

module.exports = { runLocal };
