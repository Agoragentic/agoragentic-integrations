"""Build and test the next family SDKs without changing the checked-in release inputs."""

import argparse
import difflib
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
NODE = "1.8.2"
PYTHON = "1.8.1"
# Reviewed family clients and the two suites that exercise their behavior.
PINS = {
    "sdk/node/families.js": "5881dbd6aef6cee3833054f3dd9288ac62342177002db6daa8136e06071416d4",
    "sdk/node/families.d.ts": "bf3b23c959715700fe1652261deaee119ba1b857f2de30aec4d0a10c4f0f91c9",
    "sdk/python/src/agoragentic/families.py": "24de95753c90656776d9c8056f7cb5d7d953f65accdad0634db814e3b949229d",
    "test/family-client.test.mjs": "7893f981d470f4deae261e319fc36177aa8ac69e536c89d61b3921665cac8ffe",
    "sdk/python/tests/test_families.py": "218f914a81be519ae86ff02d55763bbf7619693e9346c7490d9b0ca1715c793d",
}


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def replace_once(text, old, new):
    require(text.count(old) == 1, f"Unexpected source for {old}")
    return text.replace(old, new)


def read(path):
    return path.read_text(encoding="utf-8")


def write(path, text):
    path.write_text(text, encoding="utf-8", newline="\n")


def stage(work):
    # Copy only tracked inputs. Exclude local caches, build outputs and installed modules.
    paths = ["sdk/stable", "sdk/node", "sdk/agent-os-cli", "sdk/python",
             "mcp/package.json", "test/family-client.test.mjs"]
    subprocess.run(["git", "diff", "--exit-code", "--quiet", "HEAD", "--", *paths],
                   cwd=ROOT, check=True)
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--", *paths], cwd=ROOT)
    for name in tracked.decode().split("\0"):
        if not name:
            continue
        source = ROOT / name
        require(source.resolve() == source and source.is_file(), f"Unexpected input {name}")
        (work / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, work / name)
    for name, expected in PINS.items():
        require(sha(work / name) == expected, f"Review changed family input {name}")


def prepare(work):
    # Staging only. The stable builder checks a same-version wrapper alongside the SDK.
    stable = work / "sdk/stable"
    sdk = stable / "node/package.json"
    cli = stable / "agent-os-cli/package.json"
    pins = stable / "shared-files.json"
    package = json.loads(read(sdk))
    wrapper = json.loads(read(cli))
    shared = json.loads(read(pins))
    require(package["version"] == wrapper["version"] == "1.8.1", "Review the npm baseline")
    require(wrapper["dependencies"] == {"agoragentic": "^1.8.1"}, "Review the wrapper")
    require("./families" not in package["exports"], "Review the existing family export")
    package["version"] = wrapper["version"] = NODE
    wrapper["dependencies"]["agoragentic"] = "^" + NODE
    package["exports"]["./families"] = {"types": "./families.d.ts", "default": "./families.js"}
    for name in ("families.js", "families.d.ts"):
        require(name not in package["files"] and name not in shared["node"], name)
        package["files"].append(name)
        shared["node"][name] = PINS["sdk/node/" + name]
    for path, obj in ((sdk, package), (cli, wrapper), (pins, shared)):
        write(path, json.dumps(obj, ensure_ascii=False, indent=2) + "\n")
    python = work / "sdk/python"
    edits = {
        stable / "node/index.js": ("const SDK_VERSION = '1.8.1'", f"const SDK_VERSION = '{NODE}'"),
        stable / "node/README.md": ("v1;node_sdk;1.8.1;direct", f"v1;node_sdk;{NODE};direct"),
        python / "pyproject.toml": ('version = "1.8.0"', f'version = "{PYTHON}"'),
        python / "src/agoragentic/__init__.py": ('__version__ = "1.8.0"', f'__version__ = "{PYTHON}"'),
        python / "src/agoragentic/client.py": ('_SDK_VERSION = "1.8.0"', f'_SDK_VERSION = "{PYTHON}"'),
        python / "README.md": ("v1;python_sdk;1.8.0;direct", f"v1;python_sdk;{PYTHON};direct"),
    }
    for path, (old, new) in edits.items():
        write(path, replace_once(read(path), old, new))
    # Save the precise candidate inputs for review alongside the tested archives.
    delta = []
    for path in [sdk, cli, pins, *edits]:
        name = path.relative_to(work).as_posix()
        delta.extend(difflib.unified_diff(read(ROOT / name).splitlines(True),
                                          read(path).splitlines(True), "a/" + name, "b/" + name))
    return "".join(delta)


def verify_node(work, dist, consumer, tsc):
    tmp = work / "tmp"
    tmp.mkdir()
    subprocess.run(["node", "sdk/stable/check.mjs"], cwd=work, check=True,
                   env={**os.environ, "TMPDIR": str(tmp)})
    archive, = tmp.glob(f"stable-npm-*/agoragentic-{NODE}.tgz")
    package = dist / archive.name
    shutil.copyfile(archive, package)
    write(consumer / "package.json", '{"private":true}\n')
    subprocess.run(["npm", "install", "--offline", "--ignore-scripts", "--no-audit",
                    "--no-fund", "--no-package-lock", package], cwd=consumer, check=True)
    installed = consumer / "node_modules/agoragentic"
    require(installed.resolve() == installed, "Expected an extracted package")
    meta = json.loads(read(installed / "package.json"))
    require(meta["version"] == NODE and meta["name"] == "agoragentic", "Wrong npm package")
    for name in ("families.js", "families.d.ts"):
        require(sha(installed / name) == PINS["sdk/node/" + name], f"Wrong installed {name}")
    subprocess.run(["node", "-e", """
const assert = require('node:assert/strict');
const {resolve} = require('node:path');
assert.equal(require.resolve('agoragentic/families'), resolve('node_modules/agoragentic/families.js'));
assert.equal(typeof require('agoragentic/families').createFamilyClient, 'function');
"""], cwd=consumer, check=True)
    test = replace_once(read(work / "test/family-client.test.mjs"),
                        "'../sdk/node/families.js'", "'agoragentic/families'")
    write(consumer / "installed.test.mjs", test + """
assert.equal(import.meta.resolve('agoragentic/families'),
             new URL('./node_modules/agoragentic/families.js', import.meta.url).href);
""")
    subprocess.run(["node", "--test", "installed.test.mjs"], cwd=consumer, check=True)
    write(consumer / "contract.mts", """
import { createFamilyClient, type FamilyControlReview } from 'agoragentic/families';
const client = createFamilyClient({token: 'unused'});
const review: FamilyControlReview = {expectedRevision: 1, expectedWriter: undefined};
client.control('root', 'child', 'pause', review);
client.control('root', 'child', 'revoke');
// @ts-expect-error A review requires the revision observed during inspection.
client.control('root', 'child', 'approve', {expectedWriter: 'writer'});
""")
    subprocess.run([tsc, "--strict", "--exactOptionalPropertyTypes", "--noEmit", "--module",
                    "NodeNext", "--target", "ES2022", "contract.mts"], cwd=consumer, check=True)


def verify_minimum_node(dist, consumer, node):
    # Node 18.0.0 predates the test runner API used by the full suite.
    consumer.mkdir()
    write(consumer / "package.json", '{"private":true}\n')
    env = {**os.environ, "PATH": str(node.parent) + os.pathsep + os.environ["PATH"]}
    subprocess.run([node.parent / "npm", "install", "--offline", "--ignore-scripts", "--no-audit",
                    "--no-fund", "--no-package-lock", dist / f"agoragentic-{NODE}.tgz"],
                   cwd=consumer, check=True, env=env)
    write(consumer / "controls.mjs", """
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {createFamilyClient} from 'agoragentic/families';

assert.equal(process.version, 'v18.0.0');
assert.equal(createRequire(import.meta.url)('agoragentic/families').createFamilyClient, createFamilyClient);
const seen = [];
const server = createServer(async (req, res) => {
  let body = '';
  for await (const part of req) body += part;
  seen.push(JSON.parse(body));
  res.end('{}');
});
await new Promise(ok => server.listen(0, '127.0.0.1', ok));
try {
  const target = '11111111-1111-4111-8111-111111111111';
  const review = {expectedRevision: 3, expectedWriter: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'};
  const client = createFamilyClient({token: 'a'.repeat(40), port: server.address().port});
  for (const action of ['pause', 'resume', 'approve', 'release', 'retire', 'revoke']) {
    await client.control(target, target, action, review);
    assert.deepEqual(seen.splice(0), [{target, action, ...(action === 'revoke' ? {} : review)}]);
  }
  console.log(process.version, 'installed family controls passed');
} finally {
  server.close();
}
""")
    subprocess.run([node, "controls.mjs"], cwd=consumer, check=True, env=env)


def verify_python(work, archive, consumer, executable, build_wheels=None):
    consumer.mkdir()
    subprocess.run([executable, "-I", "-m", "venv", "env"], cwd=consumer, check=True)
    python = consumer / "env/bin/python"
    pip = [python, "-I", "-m", "pip", "install", "--no-index", "--no-cache-dir"]
    if build_wheels:
        subprocess.run([*pip, "--find-links", build_wheels, "--require-hashes", "-r",
                        work / "sdk/python/requirements-build.txt"], cwd=consumer, check=True)
    subprocess.run([*pip, "--no-deps", "--no-build-isolation", archive], cwd=consumer, check=True)
    subprocess.run([python, "-I", "-c", """
from hashlib import sha256
from importlib.metadata import version
from pathlib import Path
import sys
from agoragentic import __version__, client, families
path = Path(families.__file__).resolve()
path.relative_to(Path(sys.prefix).resolve())
print(sys.version.split()[0], "installed family client", __version__)
assert __version__ == client._SDK_VERSION == version("agoragentic") == sys.argv[1]
assert sha256(path.read_bytes()).hexdigest() == sys.argv[2]
""", PYTHON, PINS["sdk/python/src/agoragentic/families.py"]], cwd=consumer, check=True)
    suite = consumer / "test_families.py"
    shutil.copyfile(work / "sdk/python/tests/test_families.py", suite)
    subprocess.run([python, "-I", "-m", "unittest", "discover", "-s", ".", "-p", suite.name, "-v"],
                   cwd=consumer, check=True)


def provenance(revision, commit, pull=None):
    # Read the raw headers so a shallow checkout still records both merge parents.
    headers = commit.split(b"\n\n", 1)[0].splitlines()
    tree, = [line[5:].decode("ascii") for line in headers if line.startswith(b"tree ")]
    parents = [line[7:].decode("ascii") for line in headers if line.startswith(b"parent ")]
    result = {"source": revision, "source_tree": tree, "parents": parents}
    if pull is not None:
        base, head = pull["base"]["sha"], pull["head"]["sha"]
        require(parents == [base, head], "Unexpected pull request merge parents")
        result.update(pr_base=base, pr_head=head)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--tsc", type=Path, required=True)
    parser.add_argument("--minimum-node", type=Path, required=True)
    parser.add_argument("--python-consumer", type=Path, action="append", required=True)
    parser.add_argument("--build-wheels", type=Path, required=True)
    args = parser.parse_args()
    require(len(args.python_consumer) == 2, "Expected oldest and newest supported Python consumers")
    output = args.output.resolve()
    require(not output.is_relative_to(ROOT), "Choose a new output directory outside the checkout")
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    commit = subprocess.check_output(["git", "cat-file", "commit", revision], cwd=ROOT)
    pull = None
    if os.environ.get("GITHUB_EVENT_NAME") == "pull_request":
        pull = json.loads(read(Path(os.environ["GITHUB_EVENT_PATH"])))["pull_request"]
    source = provenance(revision, commit, pull)
    with tempfile.TemporaryDirectory() as scratch:
        root = Path(scratch).resolve()
        work, dist, consumer = root / "source", root / "dist", root / "consumer"
        dist.mkdir()
        consumer.mkdir()
        stage(work)
        patch = prepare(work)
        verify_node(work, dist, consumer, args.tsc.resolve())
        verify_minimum_node(dist, root / "minimum-node", args.minimum_node.absolute())
        subprocess.run([sys.executable, "-I", "-m", "build", "--no-isolation", "--outdir", dist],
                       cwd=work / "sdk/python", check=True)
        wheel = dist / f"agoragentic-{PYTHON}-py3-none-any.whl"
        for expected, interpreter in zip(("3.8", "3.14"), args.python_consumer):
            version = subprocess.check_output([interpreter, "-I", "-c",
                                               "import sys; print('%s.%s' % sys.version_info[:2])"],
                                              text=True).strip()
            require(version == expected, f"Expected Python {expected}, found {version}")
            verify_python(work, wheel, root / ("wheel-" + expected), interpreter.resolve())
        verify_python(work, wheel, root / "wheel-build-python", sys.executable)
        verify_python(work, dist / f"agoragentic-{PYTHON}.tar.gz", root / "sdist", sys.executable,
                      args.build_wheels.resolve())
        require({p.name for p in dist.iterdir()} == {
            f"agoragentic-{NODE}.tgz", f"agoragentic-{PYTHON}-py3-none-any.whl",
            f"agoragentic-{PYTHON}.tar.gz"}, "Unexpected artifacts")
        write(dist / "candidate-inputs.diff", patch)
        manifest = {
            **source, "publish_authorized": False, "node": NODE, "python": PYTHON,
            "inputs": PINS, "sha256": {p.name: sha(p) for p in sorted(dist.iterdir())},
        }
        write(dist / "manifest.json", json.dumps(manifest, indent=2) + "\n")
        shutil.copytree(dist, output)
        for name, digest in manifest["sha256"].items():
            require(sha(output / name) == digest, f"Artifact mismatch {name}")
        print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
