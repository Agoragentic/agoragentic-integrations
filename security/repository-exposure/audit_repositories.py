#!/usr/bin/env python3
"""Acquire owned repositories as inert mirrors and retain redacted audit results.

No repository code, hooks, package manager, workflow or credential validation is
executed. Existing mirrors are reused only after their origin is verified.
"""
from __future__ import annotations
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
REPO_NAME = re.compile(r"(?:Agoragentic|rhein1)/[A-Za-z0-9_.-]+\Z", re.I)
FULL_SHA = re.compile(r"[0-9a-f]{40}\Z")

def default_branch(row):
    branch = row.get("defaultBranchRef")
    name = branch.get("name") if isinstance(branch, dict) else None
    if not isinstance(name, str) or not name or "\0" in name:
        raise ValueError("Default branch name is unavailable")
    return name

def now():
    return datetime.now(timezone.utc).isoformat()

def save(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)

def command(args, timeout=120):
    return subprocess.run(args, capture_output=True, timeout=timeout, encoding="utf-8", errors="replace", env={**os.environ, "GIT_TERMINAL_PROMPT":"0", "GCM_INTERACTIVE":"Never"}, **({"creationflags":subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}))

def inventory():
    rows = []
    for owner in ("Agoragentic", "rhein1"):
        proc = command(["gh", "repo", "list", owner, "--limit", "1000", "--json", "nameWithOwner,isPrivate,isArchived,isFork,defaultBranchRef,diskUsage,url"])
        if proc.returncode:
            raise RuntimeError("Repository inventory unavailable for " + owner)
        found = json.loads(proc.stdout)
        if len(found) >= 1000:
            raise RuntimeError("Inventory may be truncated")
        if any(not REPO_NAME.fullmatch(r["nameWithOwner"]) or r["nameWithOwner"].split("/")[0].lower() != owner.lower() for r in found):
            raise RuntimeError("Unexpected inventory owner")
        rows.extend(found)
    return {"schema":"agoragentic.repository-inventory.v1", "capturedAt":now(), "repositories":rows, "counts":{"all":len(rows), "activeOriginals":sum(not r["isArchived"] and not r["isFork"] for r in rows), "forks":sum(r["isFork"] for r in rows), "archived":sum(r["isArchived"] for r in rows)}}

def mirror_repo(row, output):
    name = row["nameWithOwner"]
    if not REPO_NAME.fullmatch(name):
        raise ValueError("Repository name rejected")
    url = "https://github.com/" + name + ".git"
    mirrors = (output / "mirrors").resolve()
    target = mirrors / (name.replace("/", "__") + ".git")
    hooks = output / "empty-hooks"
    hooks.mkdir(parents=True, exist_ok=True)
    base = ["git", "-c", "core.hooksPath=" + str(hooks.resolve()), "-c", "protocol.file.allow=never"]
    result = {"repo":name, "mirror":str(target), "startedAt":now(), "status":"unknown"}
    try:
        if target.exists():
            if target.is_symlink() or target.resolve().parent != mirrors:
                raise ValueError("Mirror path is not owned")
            origin = command(base + ["-C", str(target), "remote", "get-url", "origin"])
            if origin.returncode or origin.stdout.strip().lower() != url.lower():
                raise ValueError("Existing mirror origin differs")
            proc = command(base + ["-C", str(target), "fetch", "--prune", "--quiet", "origin"], timeout=1200)
        else:
            mirrors.mkdir(parents=True, exist_ok=True)
            proc = command(base + ["clone", "--mirror", "--quiet", url, str(target)], timeout=1200)
        if proc.returncode:
            result.update(status="unavailable", reason="git-mirror-failed", exitCode=proc.returncode)
        else:
            local_git = base + ["-C", str(target)]
            refs = command(local_git + ["for-each-ref", "--format=%(objectname) %(refname)"])
            if refs.returncode:
                raise ValueError("Fetched refs unavailable")
            ref_rows = refs.stdout.splitlines()
            result.update(refCount=len(ref_rows), refs=ref_rows, head=None)
            if not ref_rows:
                result.update(status="empty")
            else:
                branch = default_branch(row)
                ref = f"refs/heads/{branch}"
                if command(local_git + ["check-ref-format", ref]).returncode:
                    raise ValueError("Invalid default branch ref")
                head = command(local_git + ["rev-parse", "--verify", ref + "^{commit}"])
                if head.returncode or not FULL_SHA.fullmatch(head.stdout.strip()):
                    raise ValueError("Fetched default branch is unavailable")
                if command(local_git + ["symbolic-ref", "HEAD", ref]).returncode:
                    raise ValueError("Mirror HEAD could not be refreshed")
                verified = command(local_git + ["rev-parse", "--verify", "HEAD^{commit}"])
                if verified.returncode or verified.stdout.strip() != head.stdout.strip():
                    raise ValueError("Mirror HEAD changed")
                result.update(status="ready", defaultBranch=branch, head=head.stdout.strip())
    except (subprocess.TimeoutExpired, ValueError, OSError) as exc:
        result.update(status="unavailable", reason=type(exc).__name__)
    result["finishedAt"] = now()
    save(output / "acquisition" / (name.replace("/", "__") + ".json"), result)
    return result

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--prepare-only", action="store_true")
    parser.add_argument("--workers", type=int, default=3, choices=range(1,5))
    args = parser.parse_args()
    output = args.output.resolve()
    if os.name == "nt" and output.drive.lower() != "d:":
        raise SystemExit("Audit storage must be on D:")
    inv = inventory()
    save(output / "inventory.json", inv)
    print(json.dumps({"inventory":inv["counts"]}), flush=True)
    acquisitions = []
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        pending = {pool.submit(mirror_repo, row, output):row for row in inv["repositories"]}
        for future in as_completed(pending):
            item = future.result()
            acquisitions.append(item)
            print(json.dumps({"repo":item["repo"], "acquisition":item["status"], "refs":item.get("refCount")}), flush=True)
    save(output / "acquisitions.json", {"capturedAt":now(), "results":acquisitions})
    if args.prepare_only:
        return 0 if all(r["status"] in ("ready", "empty") for r in acquisitions) else 2
    raise SystemExit("Use --prepare-only until the scanner route has passed qualification")

if __name__ == "__main__":
    sys.exit(main())
