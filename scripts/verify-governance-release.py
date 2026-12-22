"""Verify the npm 1.8.1 and Python 1.8.0 archives in a disposable, offline consumer."""
import argparse
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import venv
import zipfile


NPM_VERSION = "1.8.1"
PYTHON_VERSION = "1.8.0"


def run(command, cwd, *, capture=False):
    env = {**os.environ, "PIP_NO_INDEX": "1", "PIP_DISABLE_PIP_VERSION_CHECK": "1",
           "npm_config_offline": "true", "npm_config_ignore_scripts": "true"}
    return subprocess.run(command, cwd=cwd, env=env, check=True, text=True,
                          stdout=subprocess.PIPE if capture else None, timeout=120).stdout


def verify(directory):
    sdk = directory / f"agoragentic-{NPM_VERSION}.tgz"
    cli = directory / f"agoragentic-os-{NPM_VERSION}.tgz"
    wheel = directory / f"agoragentic-{PYTHON_VERSION}-py3-none-any.whl"
    source = directory / f"agoragentic-{PYTHON_VERSION}.tar.gz"
    artifacts = [sdk, cli, wheel, source]
    if set(directory.iterdir()) != set(artifacts) or any(
            not f.is_file() or f.is_symlink() for f in artifacts):
        raise ValueError("Use a directory containing only the four release archives.")
    npm = shutil.which("npm")
    if not npm:
        raise RuntimeError("npm is required.")
    with tempfile.TemporaryDirectory(prefix="governance-") as tmp:
        project = Path(tmp)
        (project / "package.json").write_text('{"name":"local-consumer","private":true}', encoding="utf8")
        install = [npm, "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"]
        run([*install, str(sdk)], project, capture=True)
        # Exercise the SDK-only install first. Then install the compatibility
        # wrapper alongside it and confirm both historical aliases still work.
        sdk_demo = run([npm, "exec", "--offline", "--", "agoragentic", "demo", "--json"],
                       project, capture=True)
        if json.loads(sdk_demo)["result"]["published"] is not False:
            raise RuntimeError("The SDK-only demo did not stop publication")
        run([*install, str(sdk), str(cli)], project, capture=True)
        for name in ("agoragentic", "agoragentic-os"):
            manifest = project / "node_modules" / name / "package.json"
            package = json.loads(manifest.read_text(encoding="utf8"))
            if package["name"] != name or package["version"] != NPM_VERSION:
                raise RuntimeError(f"Unexpected installed package for {name}")
        for alias in ("agoragentic", "agora", "agoragentic-os"):
            args = [npm, "exec", "--offline", "--", alias, "demo", "--json"]
            result = json.loads(run(args, project, capture=True))["result"]
            if result["published"] or [r["outcome"] for r in result["receipts"]] != [
                    "completed", "not_executed"]:
                raise RuntimeError(f"Demo failed for {alias}")
            preview = json.loads(run([*args[:-2], "onboard", "--auto", "--json"], project, capture=True))["result"]
            if (preview["mode"] != "preview" or preview["profile"] != "developer"
                    or preview["discovery"]["status"] != "offline" or
                    [r["decision"]["decision"] for r in preview["proof"]["receipts"]] != ["allow", "ask", "deny"]):
                raise RuntimeError(f"Offline onboarding failed for {alias}")
        if (project / ".agoragentic").exists() or (project / "agoragentic.yaml").exists():
            raise RuntimeError("Demo wrote into the project")
        run([npm, "exec", "--offline", "--", "agoragentic", "init", "--yes"], project, capture=True)
        consumer = project / "venv"
        venv.create(consumer, with_pip=True)
        python = consumer / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        run([python, "-I", "-m", "pip", "install", "--no-index", "--no-deps", str(wheel)],
            project, capture=True)
        run([python, "-I", "-B", "-c", """
import json, sys
from pathlib import Path
from agoragentic import __version__, GovernanceError, govern, load_policy
from agoragentic.client import _SDK_VERSION
assert __version__ == _SDK_VERSION == sys.argv[1]
policy = load_policy()
assert policy["authority"] == {"retry": "owner_only", "spend": "owner_only"}
secret = "fixture-private-value"
published = []
try:
    govern(published.append, action="note.publish")(secret)
except GovernanceError as exc:
    assert exc.code == "explicit_approval_required" and not published
else:
    raise AssertionError("The installed Python client ignored the CLI policy")
policy["actions"]["note.trim"] = {"decision": "allow"}
assert govern(str.strip, action="note.trim", policy=policy)(" " + secret) == secret
raw = [p.read_text(encoding="utf8") for p in Path(".agoragentic/receipts").glob("*.json")]
assert len(raw) == 2 and all(secret not in r for r in raw)
assert {json.loads(r)["outcome"] for r in raw} == {"not_executed", "completed"}
""", PYTHON_VERSION], project)
        # Compare all package files, ignoring wheel timestamps and build metadata.
        run([sys.executable, "-I", "-m", "pip", "wheel", "--no-index", "--no-build-isolation",
             "--no-deps", "--wheel-dir", str(project), str(source)], project, capture=True)
        def payload(archive):
            with zipfile.ZipFile(archive) as package:
                # PyPI resolves README links against pypi.org, outside the source tree.
                metadata = package.read(f"agoragentic-{PYTHON_VERSION}.dist-info/METADATA").decode("utf8")
                links = set(re.findall(r"\]\(([^)\s]+)", metadata))
                repo = "https://github.com/Agoragentic/agoragentic-integrations/blob/main/"
                if not {repo + "docs/ONBOARDING.md", repo + "mcp/README.md"} <= links:
                    raise RuntimeError("Missing published onboarding or MCP guide link")
                if any(link.startswith(("./", "../")) for link in links):
                    raise RuntimeError("Repository-relative README link in Python distribution")
                return {name: package.read(name) for name in package.namelist()
                        if name.startswith("agoragentic/")}
        if payload(wheel) != payload(project / wheel.name):
            raise RuntimeError("Python sdist and wheel have different package contents")
    return {"version": NPM_VERSION, "python_version": PYTHON_VERSION, "offline_install_verified": True, "publication_performed": False,
            "sha256": {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in artifacts}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    print(json.dumps(verify(parser.parse_args().directory.resolve()), indent=2))
