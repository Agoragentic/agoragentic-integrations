'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');
const lock = require('./schema/onboarding-tools.json');

const versions = lock.packages[''].dependencies;
const minimumNodeMajor = 18;
const nodeRequirement = 'Node ' + minimumNodeMajor + '+';
const childTimeoutMs = 90_000;
const offlineInstallTimeoutMs = 600_000;
const files = [
    'ECF.md', 'AGENTS.md', 'MICRO_ECF_LLM_BOOTSTRAP.md', 'agent.yaml', 'policy.yaml',
    '.micro-ecf/policy.json', '.micro-ecf/source-map.json', '.micro-ecf/context-packet.json',
    '.micro-ecf/policy-summary.json', '.micro-ecf/deployment-preview.json',
    '.micro-ecf/harness-export.json', '.agoragentic/context-imports/micro-ecf.json',
];
const json = value => JSON.stringify(value, null, 2) + '\n';
const hash = value => createHash('sha256').update(value).digest('hex');
const write = (dir, name, value) => fs.writeFileSync(path.join(dir, name), value, { flag: 'wx', mode: 0o600 });
function requireCheck(ok, stage, hint = 'Check Node, npm and the package cache.') {
    if (!ok) throw Object.assign(new Error('Setup stopped at ' + stage + '. ' + hint),
        { code: 'onboard_verification_failed', exitCode: 2 });
}

// Only the online, locked npm install can use the owner's proxy. Never inherit
// npm_config_* (npx can populate these from the project), credentials or TLS overrides.
function npmProxyEnvironment() {
    function setting(name) {
        const upper = process.env[name];
        const lower = process.env[name.toLowerCase()];
        requireCheck(!upper || !lower || upper === lower, 'npm proxy settings',
            'Use one consistent value for ' + name + ' and its lowercase equivalent.');
        return upper || lower;
    }
    const raw = setting('HTTPS_PROXY') || setting('HTTP_PROXY');
    if (!raw) return {};

    // Validate the original string before URL normalization can erase userinfo,
    // whitespace, a dot path or a delimiter. Never return parser errors or raw input.
    let proxy;
    if (raw.length <= 2048 && !/\s/.test(raw) &&
        /^https?:\/\/(?:[a-z0-9._-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?\/?$/i.test(raw)) {
        try { proxy = new URL(raw); } catch { /* use the fixed diagnostic below */ }
    }
    requireCheck(proxy?.hostname && proxy.port !== '0', 'npm proxy settings',
        'Use an approved HTTP or HTTPS proxy origin in HTTPS_PROXY without credentials, paths or query parameters. ' +
        'If your proxy requires credentials, use a prefilled cache and --offline.');
    const noProxy = setting('NO_PROXY');
    requireCheck(!noProxy || (noProxy.length <= 4096 && !/[^a-z0-9.*,:_\/\[\] -]/i.test(noProxy)),
        'npm proxy settings', 'Use a comma-separated NO_PROXY host list without credentials.');
    return { HTTPS_PROXY: proxy.origin, ...(noProxy ? { NO_PROXY: noProxy } : {}) };
}

function npmFailureHint(stderr) {
    // npm's raw diagnostics may contain URLs, paths or other private information.
    const code = /^(?:npm (?:error|ERR!) )?code ([A-Z0-9_]+)\b/im.exec(stderr || '')?.[1].toUpperCase();
    switch (code) {
        case 'ENOTCACHED':
            return 'The npm cache lacks a pinned package. Populate the cache online on an approved network before retrying offline.';
        case 'EINTEGRITY':
            return 'Package integrity verification failed. Check the npm cache and registry before retrying.';
        case 'CERT_HAS_EXPIRED': case 'SELF_SIGNED_CERT_IN_CHAIN': case 'DEPTH_ZERO_SELF_SIGNED_CERT':
        case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE': case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
            return 'Check the registry certificate and approved network trust settings. Keep TLS verification enabled.';
        case 'E407': case 'EAI_AGAIN': case 'ENOTFOUND': case 'ECONNREFUSED': case 'ECONNRESET':
        case 'ETIMEDOUT': case 'ERR_SOCKET_TIMEOUT': case 'EHOSTUNREACH': case 'ENETUNREACH':
            return 'Check npm registry access and HTTPS_PROXY. Use a credential-free proxy origin or a prefilled cache with --offline.';
        default:
            return undefined;
    }
}

// Run fixed Node entry points only. Do not resolve executables, npm settings,
// host hooks or dependencies from the workspace being onboarded.
function child(cwd, script, args, input, env = {}, timeout = childTimeoutMs) {
    const result = spawnSync(process.execPath, [script, ...args], {
        cwd, env: { ...env, ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) },
        input: input === undefined ? '' : JSON.stringify(input), encoding: 'utf8', timeout,
        maxBuffer: 2 * 1024 * 1024, shell: false, windowsHide: true,
    });
    if (args[0] === 'ci' && result.error?.code === 'ETIMEDOUT') {
        requireCheck(false, 'npm ci after ' + timeout / 1000 + ' seconds', 'The install timed out. Check disk activity and retry.');
    }
    if (result.error || result.status !== 0) {
        requireCheck(false, path.basename(script) + ' ' + (args[0] || 'probe'),
            args[0] === 'ci' ? npmFailureHint(result.stderr) : undefined);
    }
    return result.stdout;
}

function requireNode() {
    requireCheck(Number(process.versions.node.split('.')[0]) >= minimumNodeMajor,
        nodeRequirement, 'Use a maintained Node.js LTS release.');
}

function prerequisites() {
    requireNode();
    const bin = path.dirname(process.execPath);
    const npm = ['../lib/node_modules/npm/bin/npm-cli.js', 'node_modules/npm/bin/npm-cli.js',
        '../share/nodejs/npm/bin/npm-cli.js'].map(p => path.resolve(bin, p)).find(p => fs.existsSync(p));
    requireCheck(npm, nodeRequirement + ' with npm');
    return { npm, bin };
}

function install(dir, offline) {
    const { npm, bin } = prerequisites();
    write(dir, 'package.json', json({ name: lock.name, private: true, dependencies: versions }));
    write(dir, 'package-lock.json', json(lock));
    write(dir, 'empty.npmrc', '');
    const config = path.join(dir, 'empty.npmrc');
    // No project npmrc, user credentials, lifecycle scripts or unpinned resolution.
    const cache = process.platform === 'win32'
        ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'npm-cache') : path.join(os.homedir(), '.npm');
    child(dir, npm, ['ci', '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund',
        '--no-update-notifier', '--fetch-retries=1',
        '--registry=https://registry.npmjs.org/', '--userconfig', config, '--globalconfig', path.join(dir, 'global.npmrc'),
        '--cache', cache, offline ? '--offline' : '--prefer-offline'], undefined,
    { HOME: dir, USERPROFILE: dir, PATH: bin, TMP: dir, TEMP: dir, TMPDIR: dir,
        ...(offline ? {} : npmProxyEnvironment()) },
    offline ? offlineInstallTimeoutMs : childTimeoutMs);
    for (const [name, version] of Object.entries(versions)) {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', name, 'package.json'), 'utf8'));
        requireCheck(pkg.name === name && pkg.version === version, 'package versions');
    }
}

function hookConfig(dir) {
    // Both values are absolute, owner-local paths. Reject metacharacters in
    // command-launching paths including Windows environment expansion.
    const quote = value => {
        requireCheck(/^[a-zA-Z0-9._:/\\ ()-]+$/.test(value), 'host command path');
        return '"' + value + '"';
    };
    const command = quote(process.execPath) + ' ' + quote(path.join(dir, 'boundary.cjs'));
    return { hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command }] }] } };
}

function boundary(root, summary, policy, reviewEdits) {
    return { project: root, summary: path.join(root, 'AGORAGENTIC.md'),
        digest: hash(summary), policy, reviewEdits };
}

function verifyHook(dir, root, summary) {
    const results = [];
    for (const [tool, input, expected] of [
        ['Read', { file_path: path.relative(root, summary) }, 'allow'], ['Bash', { command: 'echo sample' }, 'deny'],
    ]) {
        const result = JSON.parse(child(dir, path.join(dir, 'boundary.cjs'), [],
            { cwd: root, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input }));
        const decision = result.hookSpecificOutput?.permissionDecision;
        requireCheck(decision === expected, 'host hook ' + expected);
        results.push(decision);
    }
    return results;
}

function localPolicy(profile, micro) {
    const policy = micro.createDefaultPolicy('Agoragentic ' + profile.label);
    policy.agent_manifest.primary_goal = profile.goal;
    policy.context_policy.allowed_sources = ['local_docs'];
    policy.context_policy.local_allow = ['WORKSPACE.md'];
    policy.tool_policy.allowed_tools = [...new Set(['project.inventory', profile.first])];
    policy.tool_policy.denied_tools = ['git.push', 'pr.open', 'publish', 'deploy', 'wallet.spend', 'marketplace.execute',
        'child.launch', 'schedule.enable', 'credentials.read', 'scope.expand'];
    policy.approval_policy = { autonomous: policy.tool_policy.allowed_tools,
        human_gated: ['scope.request', ...profile.review] };
    policy.budget_policy.max_daily_spend_usdc = 0;
    policy.swarm_policy.max_agents = 1;
    return policy;
}

async function prepare({ dir, profile, summary, offline, connect, project }) {
    install(dir, offline);
    const scratch = path.join(dir, 'context');
    fs.mkdirSync(scratch, { mode: 0o700 });
    write(scratch, 'WORKSPACE.md', summary);
    const modules = path.join(dir, 'node_modules');
    const micro = await import(pathToFileURL(path.join(modules, 'agoragentic-micro-ecf/src/core.mjs')).href);
    const plan = micro.buildInstallPlan({ targetDir: scratch });
    requireCheck(plan.ok && plan.approval_required && plan.no_writes_performed, 'Micro ECF plan');
    const policy = localPolicy(profile, micro);
    fs.mkdirSync(path.join(scratch, '.micro-ecf'), { mode: 0o700 });
    write(scratch, '.micro-ecf/policy.json', json(policy));
    write(scratch, 'ECF.md', micro.buildEcfMd(policy));
    const installed = micro.installProject({ targetDir: scratch, approved: true });
    requireCheck(installed.ok && installed.approved, 'Micro ECF install');
    const map = JSON.parse(fs.readFileSync(path.join(scratch, '.micro-ecf/source-map.json'), 'utf8'));
    requireCheck(map.sources.length === 1 && map.sources[0].path === 'WORKSPACE.md'
        && map.sources[0].hash === 'sha256:' + hash(summary), 'marker-only source map');
    const guard = {
        schema: 'agoragentic.harness.policy.v1',
        context_policy: policy.context_policy, tool_policy: policy.tool_policy,
        budget_policy: policy.budget_policy, approval_policy: policy.approval_policy,
        memory_policy: policy.memory_policy, swarm_policy: policy.swarm_policy,
        deployment_policy: policy.deployment_policy,
    };
    write(scratch, 'agent.yaml', json({ schema: 'agoragentic.harness.agent.v1', ...policy.agent_manifest }));
    write(scratch, 'policy.yaml', json(guard));
    const cli = path.join(modules, 'agoragentic-harness-core/bin/agoragentic-harness.mjs');
    const harness = (...args) => JSON.parse(child(scratch, cli, args));
    const check = harness('validate');
    requireCheck(check.ok && check.authority?.no_spend && check.authority.no_deploy && check.authority.no_marketplace_publish, 'Harness validation');
    const imported = harness('context', 'import', '--from', 'micro-ecf');
    const valid = imported.context_import?.validation;
    requireCheck(imported.ok && valid?.status === 'verified' && valid.ready && valid.checked_sources === 1, 'Harness context import');
    const status = harness('context', 'status').status;
    requireCheck(status?.ready && status.imports.some(i => i.source === 'micro-ecf' && i.validation?.ready), 'Harness context status');
    write(dir, 'boundary.cjs', fs.readFileSync(path.join(__dirname, 'onboarding-hook.js')));
    const reviewEdits = profile.review.includes('file.edit');
    // Use a temporary boundary for both probes. Keep a project-bound
    // configuration only if the owner requested the host connection.
    write(dir, 'boundary.json', json({ ...boundary(scratch, summary, guard, reviewEdits), summary: path.join(scratch, 'WORKSPACE.md') }));
    const decisions = verifyHook(dir, scratch, path.join(scratch, 'WORKSPACE.md'));
    fs.unlinkSync(path.join(dir, 'boundary.json'));
    fs.unlinkSync(path.join(dir, 'decisions.jsonl'));
    if (connect) write(dir, 'boundary.json', json(boundary(project, summary, guard, reviewEdits)));
    return { artifacts: Object.fromEntries(files.map(file => [file, fs.readFileSync(path.join(scratch, file), 'utf8')])),
        evidence: { versions, context: valid.status, checked_sources: valid.checked_sources, hook_probe: decisions } };
}

// Compare the retained runtime to its install snapshot without executing it.
// This is a local drift check, not an attestation by the host.
function runtimeHash(dir) {
    const digest = createHash('sha256');
    let remaining = 128 * 1024 * 1024;
    function visit(relative, depth) {
        const folder = path.join(dir, relative);
        requireCheck(depth < 32 && fs.realpathSync(folder) === folder, 'installed tools');
        const entries = fs.readdirSync(folder, { withFileTypes: true });
        entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        for (const entry of entries) {
            const name = path.join(relative, entry.name);
            if (entry.isDirectory()) {
                visit(name, depth + 1);
                continue;
            }
            requireCheck(entry.isFile(), 'installed package type');
            const file = path.join(dir, name);
            const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
            const fd = fs.openSync(file, O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
            try {
                const current = fs.fstatSync(fd);
                const stat = fs.lstatSync(file);
                remaining -= current.size;
                requireCheck(stat.isFile() && current.isFile() && current.dev === stat.dev && current.ino === stat.ino &&
                    current.size === stat.size && remaining >= 0, 'installed package contents');
                const body = Buffer.alloc(current.size + 1);
                const size = fs.readSync(fd, body, 0, body.length, 0);
                requireCheck(size === current.size, 'installed package size');
                digest.update(json([name, hash(body.subarray(0, size))]));
            } finally { fs.closeSync(fd); }
        }
    }
    visit('node_modules', 0);
    return digest.digest('hex');
}

module.exports = { nodeRequirement, requireNode, prerequisites, runtimeHash, prepare, versions, files, verifyHook, hookConfig, boundary };
