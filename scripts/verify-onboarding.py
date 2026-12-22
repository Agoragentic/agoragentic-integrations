"""Opt-in offline onboarding smoke test. Run with python3 scripts/verify-onboarding.py.

Requires POSIX, Node with npm, and an npm cache containing the locked tools.
The test never invokes a live agent host. It drives the CLI in synthetic
workspaces and exercises the installed hook as a local subprocess.
"""

import errno
import json
import os
import pty
import select
import shlex
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

CLI = Path(__file__).resolve().parents[1] / "sdk/node/agent-os.js"
NODE = Path(shutil.which("node") or "node").resolve(strict=True)
APPLY = ("--apply", "--offline")
CONNECT = (*APPLY, "--connect", "claude-code")
REVIEW = 'Type "apply developer" to continue: '
APPROVE = "apply developer"
DATA = Path(".agoragentic/onboarding")
SETTINGS = Path(".claude/settings.local.json")


def run(project, env, *flags, answer=None, error=None):
    """Simulate owner input only after the exact disposable-project prompt."""
    master, slave = pty.openpty()
    transcript = bytearray()
    sent = False
    try:
        with subprocess.Popen(
            [NODE, CLI, "onboard", *flags, "--json"], cwd=project, env=env,
            stdin=slave, stdout=slave, stderr=slave,
        ) as child:
            os.close(slave)
            slave = None
            deadline = time.monotonic() + 120
            try:
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not select.select([master], [], [], remaining)[0]:
                        raise TimeoutError("Onboarding did not finish")
                    try:
                        chunk = os.read(master, 8192)
                    except OSError as exc:
                        if exc.errno == errno.EIO:  # Linux closes the slave with EIO.
                            break
                        raise
                    if not chunk:
                        break
                    transcript.extend(chunk)
                    if not sent and REVIEW.encode() in transcript:
                        assert answer is not None, "Unexpected consent prompt"
                        assert str(project).encode() in transcript
                        os.write(master, (answer + "\r").encode())
                        sent = True
                        if answer == APPROVE and set(APPLY).issubset(flags) and "--local-only" not in flags:
                            # Match the longer offline npm ci limit, keeping the same overhead.
                            deadline += 600 - 90
                status = child.wait(timeout=5)
            finally:
                if child.poll() is None:
                    child.kill()
    finally:
        os.close(master)
        if slave is not None:
            os.close(slave)
    text = transcript.decode("utf-8")
    start = text.rfind('{"ok":')
    assert start >= 0, text[-1200:]
    reply, _ = json.JSONDecoder().raw_decode(text[start:])
    assert sent == (answer is not None), reply
    assert reply.get("error") == error and status == (2 if error else 0), reply
    assert reply["ok"] is (error is None)
    return reply.get("result")


def snapshot(project):
    return {str(p.relative_to(project)): p.read_bytes() if p.is_file() else None
            for p in project.rglob("*")}


def exercise_hook(project, home, env, stored):
    settings = json.loads((project / SETTINGS).read_text())
    command = settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
    hook = home / ".agoragentic-hosts" / stored["host_id"] / "boundary.cjs"
    assert hook.resolve().parent.parent == home / ".agoragentic-hosts"
    assert shlex.split(command) == [str(NODE), str(hook)]
    for name, inputs, expected in [
        ("Read", {"file_path": "AGORAGENTIC.md"}, "allow"),
        ("Read", {"file_path": "README.md"}, "ask"),
        ("Bash", {"command": "echo fixture"}, "deny"),
    ]:
        event = dict(hook_event_name="PreToolUse", cwd=str(project),
                     tool_name=name, tool_input=inputs)
        result = subprocess.run([NODE, hook], input=json.dumps(event), text=True,
                                cwd=project, env=env, capture_output=True, check=True, timeout=10)
        output = json.loads(result.stdout)["hookSpecificOutput"]
        assert output["permissionDecision"] == expected, output
    lines = hook.with_name("decisions.jsonl").read_text().splitlines()[-3:]
    assert [json.loads(line)["decision"] for line in lines] == ["allow", "ask", "deny"]
    assert all(json.loads(line)["executed"] is False for line in lines)
    assert all("README.md" not in line and "echo fixture" not in line for line in lines)


def verify(root):
    home, tmp = root / "home", root / "tmp"
    home.mkdir()
    tmp.mkdir()
    cache = Path(os.environ.get("npm_config_cache", Path.home() / ".npm")) / "_cacache"
    if not cache.is_dir():
        raise SystemExit("Populate the npm cache with the locked tools before this offline test.")
    (home / ".npm").mkdir()
    (home / ".npm/_cacache").symlink_to(cache.resolve(), target_is_directory=True)
    env = {"HOME": str(home), "PATH": str(NODE.parent), "TMPDIR": str(tmp),
           "npm_config_offline": "true", "TERM": "xterm"}

    def workspace(name):
        project = root / name
        project.mkdir()
        (project / "package.json").write_text("{}\n")
        (project / "README.md").write_text("Synthetic test project\n")
        return project

    project = workspace("declined")
    original = snapshot(project)
    run(project, env, "--check", error="not_installed")
    run(project, env, *CONNECT, answer="no", error="approval_declined")
    assert snapshot(project) == original and not (home / ".agoragentic-hosts").exists()
    print("PASS declined setup leaves workspace and host untouched", flush=True)

    project = workspace("existing-settings")
    (project / SETTINGS).parent.mkdir()
    (project / SETTINGS).write_text('{"existing":true}\n')
    original = snapshot(project)
    run(project, env, *CONNECT, error="setup_conflict")
    assert snapshot(project) == original
    print("PASS existing host settings preserved", flush=True)

    for label, flags, full, connected in [
        ("local-only", (*APPLY, "--local-only"), False, False),
        ("full", APPLY, True, False),
        ("connected", CONNECT, True, True),
    ]:
        project = workspace(label)
        result = run(project, env, *flags, answer=APPROVE)
        assert result["mode"] == "installed"
        status = result["readiness"]
        assert status["local_policy"] == "verified"
        assert status["context"] == ("verified_snapshot" if full else "not_configured")
        assert status["hook"] == ("configured" if connected else "not_configured")
        assert status["host_activation_verified"] is False
        stored = json.loads((project / DATA / "install.json").read_text())
        assert stored["full"] is full and stored["connected"] is connected
        assert (project / SETTINGS).exists() is connected
        proof = json.loads((project / DATA / "proof.json").read_text())
        assert proof["external_actions"] == 0
        assert [r["decision"]["decision"] for r in proof["receipts"]] == ["allow", "ask", "deny"]
        if full:
            assert stored["checks"]["checked_sources"] == 1
            assert stored["checks"]["context"] == "verified"
        marker = project / "AGORAGENTIC.md"
        assert marker.exists() is connected
        if connected:
            assert marker.read_bytes() == (project / DATA / "WORKSPACE.md").read_bytes()
            assert status["hook_files"] == "matched_install"
            exercise_hook(project, home, env, stored)
        original = snapshot(project)
        for repeat in [flags, ("--check",)]:
            result = run(project, env, *repeat)
            assert result["mode"] == "verified" and result["readiness"] == status
            assert snapshot(project) == original
        if not full:
            run(project, env, *APPLY, error="setup_conflict")
            assert snapshot(project) == original
        changed = marker if connected else project / DATA / "WORKSPACE.md"
        changed.write_text("Changed after setup\n")
        altered = snapshot(project)
        for repeat in [("--check",), flags]:
            run(project, env, *repeat, error="setup_drift")
            assert snapshot(project) == altered
        if connected:
            # A changed report must stop the hook even before the next install check.
            event = dict(hook_event_name="PreToolUse", cwd=str(project), tool_name="Read",
                         tool_input={"file_path": "AGORAGENTIC.md"})
            hook = home / ".agoragentic-hosts" / stored["host_id"] / "boundary.cjs"
            verdict = subprocess.run([NODE, hook], input=json.dumps(event), text=True,
                                     cwd=project, env=env, capture_output=True, check=True, timeout=10)
            assert json.loads(verdict.stdout)["hookSpecificOutput"]["permissionDecision"] == "deny"
            # Restore the disposable report to isolate a second, independent drift.
            marker.write_bytes(original[marker.name])
            assert run(project, env, "--check")["readiness"] == status
            runtime = home / ".agoragentic-hosts" / stored["host_id"]
            manifest = runtime / "node_modules/agoragentic-harness-core/package.json"
            assert manifest.resolve() == manifest and manifest.is_file()
            manifest.unlink()
            run(project, env, "--check", error="setup_drift")
            assert not manifest.exists() and snapshot(project) == original
            print("PASS allow/ask/deny hook decisions and retained runtime drift", flush=True)
        print(f"PASS {label} setup, verification, repeat and drift refusal", flush=True)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run without Python optimization to enable assertions.")
    with tempfile.TemporaryDirectory(prefix="agoragentic-onboarding-") as scratch:
        verify(Path(scratch).resolve())
