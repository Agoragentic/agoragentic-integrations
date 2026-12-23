'use strict';

// The planner consumes marker names only. Do not load workspace modules, package
// scripts, credentials, host configuration or instructions into the planner.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const { createHash } = require('node:crypto');
const governance = require('./local-governance');
const { profiles } = require('./schema/onboarding-profiles.json');
const tools = require('./onboarding-tools');

const hostGuidance = {
    'claude-code': 'Preview --connect claude-code separately before approving a project hook.',
    codex: 'Review the plan in Codex. Ask the owner before editing project instructions.',
    cursor: 'Keep project rules unchanged. Review each proposed tool in Cursor.',
    mcp: 'Inspect the public catalog with --discover only if permitted. No MCP connection is active from this command.',
    opencode: 'Check OpenCode plugin activation separately.',
    crewai: 'Wrap a single CrewAI tool at the call site before expanding access.',
    langgraph: 'Gate the selected LangGraph tool node before running the graph.',
    node: 'Bind govern() to a specific function in your Node.js loop.',
    python: 'Use the Python SDK in the calling process to govern individual tools.',
    rust: 'Review the local service boundary before starting your Rust runtime.',
};

const rootFolder = '.agoragentic/onboarding';
const metadata = rootFolder + '/install.json';
const report = 'AGORAGENTIC.md';
const hookFile = '.claude/settings.local.json';
const registry = 'https://agoragentic.com/.well-known/mcp/server.json';
const blocked = ['git.push', 'pr.open', 'publish', 'deploy', 'wallet.spend', 'marketplace.execute',
    'child.launch', 'schedule.enable', 'credentials.read', 'scope.expand'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => JSON.stringify(value, null, 2) + '\n';
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function stop(code, message) {
    throw Object.assign(new Error(message), { code, exitCode: 2 });
}

function parse(argv) {
    const options = Object.create(null);
    const switches = ['auto', 'apply', 'check', 'json', 'discover', 'offline', 'local-only'];
    for (let i = 0; i < argv.length; i++) {
        const match = /^--([a-z-]+)$/.exec(argv[i]);
        if (!match || has(options, match[1])) stop('usage_error', 'Use one value per onboarding option.');
        const key = match[1];
        if (switches.includes(key)) options[key] = true;
        else if (['dir', 'profile', 'goal', 'connect'].includes(key)) {
            const value = argv[++i];
            if (!value || value.startsWith('-') || /[\u0000-\u001f\u007f]/.test(value) || !value.trim() || value.length > 2048) {
                stop('usage_error', 'Missing or invalid value for --' + key);
            }
            options[key] = value;
        } else stop('usage_error', 'Unknown onboarding option. See agoragentic onboard --help.');
    }
    if (['auto','apply','check'].filter(k => options[k]).length > 1 ||
        (options.check && (options.goal || options.discover)) ||
        (options.check && (options.connect || options['local-only'] || options.offline)) ||
        (options.connect && (options.connect !== 'claude-code' || options['local-only'])) ||
        (options.discover && options.offline) || (options.dir && /^(?:[a-z]+:\/\/|[\\/]{2})/i.test(options.dir))) {
        stop('usage_error', 'Conflicting flags. Use one of --auto, --apply or --check. Preview setup options with --auto and omit them for --check.');
    }
    if (options.profile && !has(profiles, options.profile)) stop('usage_error', 'Choose a profile from ' + Object.keys(profiles).join(', '));
    return options;
}

// Every file the installer may touch is under a fixed, predeclared path.
// Reject links, including dangling links, without reading their targets.
function inspect(root, relative) {
    let file = root;
    for (const part of relative.split('/')) {
        file = path.join(file, part);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat) return null;
        if (stat.isSymbolicLink()) stop('unsafe_path', 'A linked onboarding path requires manual review.');
        if (file === path.join(root, relative)) return stat;
        if (!stat.isDirectory()) stop('unsafe_path', 'Expected a directory in the onboarding path.');
    }
}

function read(root, file) {
    const stat = inspect(root, file);
    if (!stat?.isFile() || stat.size > 1024 * 1024 || stat.nlink !== 1) {
        stop('setup_drift', 'Missing or unsafe onboarding file. Review the project before proceeding.');
    }
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const fd = fs.openSync(path.join(root, file), O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
    try {
        const current = fs.fstatSync(fd);
        if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev ||
            current.ino !== stat.ino || current.size !== stat.size) stop('setup_drift', 'The installed file changed.');
        const bytes = Buffer.alloc(current.size + 1);
        if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== current.size) stop('setup_drift', 'Incomplete file read.');
        return bytes.toString('utf8', 0, current.size);
    } finally { fs.closeSync(fd); }
}

function markers(root) {
    const names = {
        'node': ['package.json'], 'python': ['pyproject.toml', 'requirements.txt', 'setup.py'],
        'rust': ['Cargo.toml'], 'git': ['.git'], 'github': ['.github/workflows'],
        'claude-code': ['.claude', 'CLAUDE.md'], 'codex': ['.codex', 'AGENTS.md'],
        'cursor': ['.cursor', '.cursorrules'], 'mcp': ['.mcp.json', 'mcp.json', '.cursor/mcp.json'],
        'opencode': ['opencode.json', 'opencode.jsonc', '.opencode'],
        'langgraph': ['langgraph.json'], 'crewai': ['crew.yaml', 'config/agents.yaml'],
        'tests': ['tests','test'], 'context': ['ECF.md', '.micro-ecf'], 'harness': ['agent.yaml','policy.yaml'],
    };
    const found = {};
    for (const [id, paths] of Object.entries(names)) {
        const evidence = paths.filter(file => {
            try {
                const stat = inspect(root, file);
                return stat?.isFile() || stat?.isDirectory();
            } catch (e) {
                if (e.code === 'unsafe_path') return false;
                throw e;
            }
        });
        if (evidence.length) found[id] = evidence;
    }
    return found;
}

function choose(goal, seen) {
    const terms = [
        ['agent-creator', /\b(child|subagent|sub-agent|spawn|delegate|creat(?:e|ing) (?:an? |my )?agents?|agent creator)\b/i],
        ['marketplace-buyer', /\b(marketplace|quote|buyer|purchase|provider)\b/i],
        ['repository-maintainer', /\b(pull request|prs?|triage|maintain(?:er|ing)?|release)\b/i],
        ['researcher', /\b(research(?:er)?|citations?|investigate|sources?)\b/i],
        ['autonomous-operator', /\b(schedule|recurring|daily|monitor|operator)\b/i],
        ['developer', /\b(code|tests?|testing|build|develop(?:er|ing)?|debug|edit)\b/i],
    ];
    if (goal) return terms.find(([, regex]) => regex.test(goal))?.[0] || 'explorer';
    if (seen.github && seen.git) return 'repository-maintainer';
    return seen.node || seen.python || seen.rust ? 'developer' : 'explorer';
}

function policyFor(id) {
    const profile = profiles[id];
    const policy = governance.createDefaultPolicy();
    policy.default_decision = 'deny';
    policy.actions = Object.fromEntries([
        ...['project.inventory', profile.first].map(key => [key, { decision: 'allow' }]),
        ...['scope.request', ...profile.review].map(key => [key, { decision: 'ask' }]),
        ...blocked.map(key => [key, { decision: 'deny' }]),
    ]);
    return governance.loadPolicy(policy);
}

function firstTask(id, seen) {
    const references = Object.values(seen).flat();
    const checks = ['node', 'python', 'rust'].filter(k => seen[k]);
    switch (id) {
        case 'developer': return { projects: checks, test_folders: seen.tests || [], next: 'Review the existing test instructions before running commands.' };
        case 'repository-maintainer': return { title: 'Review project setup', draft: 'Review ' + (checks.join(', ') || 'the workspace') + ' configuration and confirm the test plan. No files changed by this task.', references };
        case 'researcher': return { question: 'Which project and host markers are present?', references, limitation: 'File contents were not read.' };
        case 'autonomous-operator': return { work: 'Report the current marker inventory', references, max_cycles: 1, schedule_enabled: false, stop: 'Stop after this report.' };
        case 'marketplace-buyer': return { method: 'GET', endpoint: '/api/execute/match', max_cost: 0, sent: false, requires_review: true };
        case 'agent-creator': return { child: 'read-only reviewer', requested_tools: ['project.inventory'], inherited_permissions: [], max_cost: 0, expires: 'end_of_review', deploy: false };
        default: return { references, detected: Object.keys(seen), scope: 'marker_names_only' };
    }
}

async function prove(id, seen, policy) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agoragentic-check-'));
    const receipts = [];
    try {
        const run = (action, task) => governance.govern(task, {
            action, policy, cwd: dir, onReceipt: receipt => receipts.push(receipt),
        })();
        const result = await run(profiles[id].first, () => firstTask(id, seen));
        let calls = 0;
        for (const [action, code] of [['scope.request','explicit_approval_required'], ['publish','policy_denied']]) {
            try { await run(action, () => { calls++; }); }
            catch (e) {
                if (e.code !== code) throw e;
                receipts.push(e.response?.receipt);
            }
        }
        if (calls || receipts.length !== 3 || receipts.some((r, i) =>
            r?.decision?.decision !== ['allow', 'ask', 'deny'][i] || r.outcome !== (i ? 'not_executed' : 'completed'))) {
            stop('canary_failed', 'The local policy check did not pass.');
        }
        return { result, receipts: receipts.map(({ path: temporary, ...evidence }) => evidence), external_actions: 0 };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function discover(fetchImpl) {
    // Fixed anonymous GET only. Never forward a task, marker, token, or redirect.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
        const res = await fetchImpl(registry, { signal: controller.signal, credentials: 'omit', redirect: 'error' });
        if (!res.ok || !res.body || !/^application\/json\b/i.test(res.headers.get('content-type') || '')) throw Error();
        const chunks = [];
        let size = 0;
        for await (const chunk of res.body) {
            size += chunk.length;
            if (size > 512 * 1024) throw Error();
            chunks.push(chunk);
        }
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (data.name !== 'agoragentic' || !Array.isArray(data.tools)) throw Error();
        // The public catalog includes external marketplace tools without a brand prefix.
        // Keep identifiers only, never tool descriptions or executable parameters.
        const names = data.tools.filter(item => item?.auth_required === false && typeof item.name === 'string'
            && /^[a-z][a-z0-9_]{0,95}$/.test(item.name)).map(item => item.name);
        return { status: 'metadata_only', source: registry, public_tools: [...new Set(names)].slice(0,100), execution_authorized: false };
    } catch {
        return { status: 'unavailable', source: registry, public_tools: [], execution_authorized: false };
    } finally { clearTimeout(timer); controller.abort(); }
}

// Confirmation is intentionally separate from the usual CLI --yes switch.
// A terminal prompt prevents piped setup. The host still has to authenticate its owner.
async function confirm(plan) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
        stop('owner_review_required', 'Review onboard --auto first. Run --apply from an interactive owner terminal.');
    }
    const text = 'apply ' + plan.profile;
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    try {
        const answer = await new Promise(resolve => {
            rl.once('close', () => resolve(''));
            rl.question('Review the exact local setup\n' + encode(plan) + 'Type "' + text + '" to continue: ', resolve);
        });
        return answer === text;
    } finally { rl.close(); }
}

function summaryFor(profile, seen) {
    return '# Local workspace markers\n\nProfile: ' + profile + '\n\n' +
        (Object.entries(seen).map(([id, evidence]) => '- ' + id + ': ' + evidence.join(', ')).join('\n') || 'No known markers.') +
        '\n\nNo project contents indexed. No remote execution authority.\n';
}

function immutableFiles(full, connected) {
    return [governance.DEFAULT_POLICY_FILE, rootFolder + '/WORKSPACE.md', rootFolder + '/proof.json',
        ...(full ? tools.files.map(f => rootFolder + '/' + f) : []), ...(connected ? [hookFile, report] : [])];
}

function hostParent() {
    return path.join(fs.realpathSync(os.homedir()), '.agoragentic-hosts');
}

function verifyInstalled(root, stored, seen, id) {
    const mismatch = () => stop('setup_drift', 'Setup changed. Compare WORKSPACE.md with the project markers and install.json with the installed files. Review in a clean copy before reconfiguring. No files were replaced.');
    if (stored.schema !== 'agoragentic.onboarding-install.v1' || stored.profile !== id ||
        typeof stored.full !== 'boolean' || typeof stored.connected !== 'boolean' || !stored.hashes) mismatch();
    const files = immutableFiles(stored.full, stored.connected);
    for (const file of files) if (digest(read(root, file)) !== stored.hashes[file]) mismatch();
    const normalized = { ...seen };
    // An explicitly installed host creates its own marker. It is not new project evidence.
    if (stored.created_claude_dir) {
        if (!stored.connected || !normalized['claude-code']?.includes('.claude')) mismatch();
        normalized['claude-code'] = normalized['claude-code'].filter(x => x !== '.claude');
        if (!normalized['claude-code'].length) delete normalized['claude-code'];
    }
    const summary = summaryFor(id, normalized);
    if (read(root, rootFolder + '/WORKSPACE.md') !== summary ||
        read(root, governance.DEFAULT_POLICY_FILE) !== encode(policyFor(id))) mismatch();
    if (stored.full) {
        const imported = JSON.parse(read(root, rootFolder + '/.agoragentic/context-imports/micro-ecf.json'));
        const map = JSON.parse(read(root, rootFolder + '/.micro-ecf/source-map.json'));
        const expected = tools.files.filter(file => file.startsWith('.micro-ecf/') && file !== '.micro-ecf/policy.json');
        if (!Array.isArray(imported.artifacts) || imported.artifacts.length !== expected.length) mismatch();
        for (const file of expected) {
            const artifact = imported.artifacts.find(item => item?.path === file);
            // Harness stableHash serializes the text as a JSON string. Micro ECF hashes raw bytes.
            if (!artifact || artifact.hash !== 'sha256:' + digest(JSON.stringify(read(root, rootFolder + '/' + file)))) mismatch();
        }
        if (imported.validation?.checked_sources !== 1 || !imported.validation.ready || imported.validation.status !== 'verified' ||
            map.sources?.[0]?.path !== 'WORKSPACE.md' ||
            map.sources?.length !== 1 || map.sources[0].hash !== 'sha256:' + digest(summary)) mismatch();
    }
    if (stored.connected) {
        if (!stored.full || typeof stored.host_id !== 'string' || !/^onboard-[0-9A-Za-z]{6}$/.test(stored.host_id)) mismatch();
        const dir = path.join(hostParent(), stored.host_id);
        if (!inspect(hostParent(), stored.host_id)?.isDirectory() || fs.realpathSync(dir) !== dir ||
            stored.runtime_hash !== tools.runtimeHash(dir) || read(root, hookFile) !== encode(tools.hookConfig(dir))) mismatch();
        const guard = JSON.parse(read(root, rootFolder + '/policy.yaml'));
        const expected = tools.boundary(root, summary, guard, profiles[id].review.includes('file.edit'));
        if (read(root, report) !== summary || read(dir, 'boundary.json') !== encode(expected) ||
            read(dir, 'boundary.cjs') !== fs.readFileSync(path.join(__dirname, 'onboarding-hook.js'), 'utf8')) mismatch();
    }
    return { local_policy: 'verified', context: stored.full ? 'verified_snapshot' : 'not_configured',
        hook: stored.connected ? 'configured' : 'not_configured',
        hook_files: stored.connected ? 'matched_install' : 'not_configured', host_activation_verified: false };
}

async function apply(root, id, seen, flags, request, proof) {
    const full = !flags['local-only'];
    const connected = !!flags.connect;
    const summary = summaryFor(id, seen);
    const created = [];
    let install;
    let complete = false;
    function createDirectory(relative) {
        const stat = inspect(root, relative);
        if (stat) {
            if (!stat.isDirectory() || relative === rootFolder) stop('setup_conflict', 'An onboarding destination already exists.');
            return;
        }
        const file = path.join(root, relative);
        fs.mkdirSync(file, { mode: 0o700 });
        created.push({ file, directory: true, identity: fs.lstatSync(file) });
    }
    function create(relative, bytes) {
        if (inspect(root, relative)) stop('setup_conflict', 'A destination already exists. No replacement is permitted.');
        const file = path.join(root, relative);
        const fd = fs.openSync(file, 'wx', 0o600);
        try {
            created.push({ file, identity: fs.fstatSync(fd) });
            fs.writeFileSync(fd, bytes);
        } finally { fs.closeSync(fd); }
    }
    const stored = { schema: 'agoragentic.onboarding-install.v1', profile: id, full, connected,
        created_claude_dir: connected && !inspect(root, '.claude'), hashes: {} };
    if (inspect(root, governance.DEFAULT_POLICY_FILE) || inspect(root, rootFolder) || (connected && (inspect(root, hookFile) || inspect(root, report)))) {
        stop('setup_conflict', 'Existing policy, onboarding directory or host settings. Review manually. No overwrite.');
    }
    if (!await confirm({ workspace: root, ...request })) stop('approval_declined', 'No setup performed.');
    try {
        const data = { [governance.DEFAULT_POLICY_FILE]: encode(policyFor(id)),
            [rootFolder + '/WORKSPACE.md']: summary, [rootFolder + '/proof.json']: encode(proof) };
        if (full) {
            let parent = fs.realpathSync(os.tmpdir());
            if (connected) {
                parent = hostParent();
                const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
                if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o077)))) {
                    stop('unsafe_path', 'The host directory must be private and owner controlled.');
                }
                if (!stat) fs.mkdirSync(parent, { mode: 0o700 });
            }
            install = fs.mkdtempSync(path.join(parent, 'onboard-'));
            const built = await tools.prepare({ dir: install, project: root, summary,
                profile: profiles[id], connect: connected, offline: flags.offline });
            for (const [name, body] of Object.entries(built.artifacts)) data[rootFolder + '/' + name] = body;
            stored.checks = built.evidence;
            if (connected) {
                stored.host_id = path.basename(install);
                stored.runtime_hash = tools.runtimeHash(install);
                data[report] = summary;
                data[hookFile] = encode(tools.hookConfig(install));
            }
        }
        if (summaryFor(id, markers(root)) !== summary) stop('setup_drift', 'Project markers changed after review.');
        createDirectory('.agoragentic');
        createDirectory(rootFolder);
        if (full) {
            createDirectory(rootFolder + '/.micro-ecf');
            createDirectory(rootFolder + '/.agoragentic');
            createDirectory(rootFolder + '/.agoragentic/context-imports');
        }
        if (connected) createDirectory('.claude');
        for (const file of immutableFiles(full, connected)) {
            create(file, data[file]);
            stored.hashes[file] = digest(data[file]);
        }
        const status = verifyInstalled(root, stored, markers(root), id);
        if (connected) stored.checks.project_hook_probe = tools.verifyHook(install, root, path.join(root, report));
        create(metadata, encode(stored));
        complete = true;
        return status;
    } finally {
        if (!complete) {
            // Only names we exclusively created. Never recursively delete a project directory.
            for (const entry of created.reverse()) {
                try {
                    const current = fs.lstatSync(entry.file);
                    if (current.dev !== entry.identity.dev || current.ino !== entry.identity.ino) continue;
                    if (entry.directory) fs.rmdirSync(entry.file);
                    else fs.unlinkSync(entry.file);
                } catch { /* Preserve non-empty directories and report the original failure. */ }
            }
        }
        if (install && (!complete || !connected)) fs.rmSync(install, { recursive: true, force: true });
    }
}

async function onboard(argv, runtime = {}) {
    const flags = parse(argv);
    tools.requireNode();
    const cwd = typeof runtime.cwd === 'function' ? runtime.cwd() : runtime.cwd || process.cwd();
    const target = path.resolve(cwd, flags.dir || '.');
    if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) stop('workspace_invalid', 'Choose an existing local directory.');
    const root = fs.realpathSync(target);
    const seen = markers(root);
    let stored;
    if (inspect(root, metadata)) {
        try { stored = JSON.parse(read(root, metadata)); }
        catch { stop('setup_drift', 'Cannot verify the existing onboarding record.'); }
        if (!stored || !has(profiles, stored.profile)) stop('setup_drift', 'Invalid installed profile.');
    }
    if (flags.check && !stored) stop('not_installed', 'Run onboard --auto to review the plan first.');
    const id = flags.profile || (flags.goal ? choose(flags.goal, seen) : stored?.profile || choose('', seen));
    const profile = profiles[id];
    const policy = policyFor(id);
    let readiness = { local_policy: 'preview_only', context: 'not_configured', hook: 'not_configured', host_activation_verified: false };
    if (stored) {
        readiness = verifyInstalled(root, stored, seen, id);
        if ((flags.connect && !stored.connected) || (flags['local-only'] && stored.full) ||
            (flags.apply && !flags['local-only'] && !stored.full)) {
            stop('setup_conflict', 'The existing setup has a different scope. No implicit upgrade.');
        }
    }
    const full = stored ? stored.full : !flags['local-only'];
    const connected = stored ? stored.connected : !!flags.connect;
    const conflicts = stored ? [] : [governance.DEFAULT_POLICY_FILE, rootFolder, ...(connected ? [hookFile, report] : [])]
        .filter(file => inspect(root, file));
    if (connected && !stored) {
        const relative = path.relative(root, hostParent());
        if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
            stop('unsafe_path', 'Select a project outside the private host tools directory and below the home directory.');
        }
    }
    const evidence = stored?.created_claude_dir ? { ...seen, 'claude-code': seen['claude-code'].filter(x => x !== '.claude') } : seen;
    if (evidence['claude-code']?.length === 0) delete evidence['claude-code'];
    const proof = await prove(id, evidence, policy);
    const handoff = Object.keys(seen).filter(key => has(hostGuidance, key))
        .map(host => ({ host, suggested_step: hostGuidance[host], active: 'unconfirmed' }));
    const request = { profile: id, goal: profile.goal, markers: seen, policy, conflicts,
        requires: full ? tools.nodeRequirement + ' with npm' : tools.nodeRequirement,
        writes: [...immutableFiles(full, connected), metadata],
        packages: full ? tools.versions : {},
        registry_access: full && !flags.offline ? 'Pinned npm packages with scripts disabled' : 'none',
        package_source: full ? flags.offline ? 'npm_cache_only' : 'npm_registry_or_cache' : 'none',
        context: 'Only the generated marker summary. No repository content, instructions or secrets.',
        host: connected ? 'Install a restrictive Claude Code PreToolUse hook and private tools in ~/.agoragentic-hosts/' : 'No host configuration changes',
        authority: { max_cost: 0, automatic_registration: false, deployment: false, publish: false, spend: false },
        grants_authority: false };
    const discovery = flags.discover ? await discover(runtime.fetch || globalThis.fetch) :
        { status: 'offline', source: registry, execution_authorized: false };
    if (flags.apply && !stored && full) tools.prerequisites();
    if (flags.apply && !stored) readiness = await apply(root, id, seen, flags, request, proof);
    const mode = stored ? 'verified' : flags.apply ? 'installed' : 'preview';
    return { schema: 'agoragentic.onboarding.v1', mode, profile: id, profiles: Object.keys(profiles),
        receipt_storage: mode === 'installed' ? rootFolder + '/proof.json' : 'ephemeral',
        markers: seen, handoff, request: mode === 'preview' ? request : null, readiness, proof, discovery,
        next: mode === 'preview'
            ? conflicts.length ? 'Stop and review existing files: ' + conflicts.join(', ') + '. No automated replacement.'
                : 'Owner review required. Repeat the same command with --apply instead of --auto. Keep --dir and the reviewed profile ' + id + '.'
            : 'Inspect .agoragentic/onboarding/proof.json. Repeat with --check and the same --dir. Verify your host separately.' };
}

function describe(result) {
    const { mode, profile, markers: found, readiness, proof, discovery } = result;
    return [
        'Agoragentic · ' + profiles[profile].label + ' · ' + mode,
        profiles[profile].goal,
        'Detected: ' + (Object.keys(found).join(', ') || 'no known project markers'),
        ...result.handoff.map(item => item.host + ': ' + item.suggested_step),
        'First local result: ' + JSON.stringify(proof.result),
        ...proof.receipts.map(r => r.decision.decision.toUpperCase() + '  ' + r.action + '  ' + r.outcome),
        'Budget: 0. No paid execution, deployment, publication or automatic registration.',
        ...(discovery.status === 'metadata_only' ? [
            'Public MCP catalog · anonymous tool names shown: ' + discovery.public_tools.length,
            ...(discovery.public_tools.length ? [discovery.public_tools.join(', ')] : []),
            'Discovery grants no execution permission. A custody freeze can hide configured tools and pause paid execution.',
        ] : ['Public discovery: ' + discovery.status]),
        'Context: ' + readiness.context + '. Hook: ' + readiness.hook + '. Host activation unverified.',
        ...(result.request ? ['If approved: ' + result.request.requires + ' · ' + result.request.package_source + ' · ' + result.request.host] : []),
        mode === 'preview' ? 'Preview only. No workspace writes. Use --json for the setup request and temporary receipts.' : 'Local setup verified.',
        result.next, '',
    ].join('\n');
}

module.exports = { onboard, describe, policyFor };
