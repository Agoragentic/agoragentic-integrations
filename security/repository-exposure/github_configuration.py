"""Read-only GitHub configuration exposure inventory.

This module deliberately uses the GitHub CLI for GET requests only. Secret values
are never printed, persisted, hashed, or returned from the detector.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import subprocess
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable
from urllib.parse import quote

from repo_exposure_checker import scan_text as core_scan_text

ROOT = Path(__file__).resolve().parent


REDACTED = "[metadata-only]"
STATUS_RE = re.compile(r"\b(?:HTTP\s+)?(403|404|429)\b", re.I)
SENSITIVE_NAME_RE = re.compile(r"(?:secret|token|password|passwd|api[_.-]?key|private[_.-]?key|credential|auth|cookie|session)", re.I)
KNOWN_VALUE_RE = re.compile(r"(?:^gh[pousr]_[A-Za-z0-9_]+$|^github_pat_[A-Za-z0-9_]+$|^AKIA[0-9A-Z]{16}$|^xox[baprs]-|^AIza[0-9A-Za-z_-]{20,}$|^sk-[A-Za-z0-9_-]{16,}$|^-----BEGIN [A-Z ]+-----|^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.)")
try:
    import gitleaks_runtime  # trusted local bridge; never loaded from a repository
except ImportError:  # pragma: no cover - supplied by the core checker when available
    gitleaks_runtime = None


@dataclass(frozen=True)
class ApiResult:
    ok: bool
    data: Any = None
    status: int | None = None
    reason: str | None = None
    endpoint: str = ""


class GhClient:
    """Small subprocess adapter; never includes response bodies in errors."""

    def __init__(self, gh_bin: str = "gh", timeout_seconds: int = 15) -> None:
        self.gh_bin, self.timeout_seconds = gh_bin, timeout_seconds

    def get(self, endpoint: str, *, paginate: bool = False) -> ApiResult:
        args = [self.gh_bin, "api", endpoint, "--method", "GET", "-H", "Accept: application/vnd.github+json"]
        if paginate:
            args.extend(["--paginate", "--slurp"])
        try:
            kwargs: dict[str, Any] = {
                "capture_output": True,
                "text": True,
                "encoding": "utf-8",
                "errors": "strict",
                "check": False,
                "timeout": self.timeout_seconds,
            }
            if os.name == "nt":
                kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            proc = subprocess.run(args, **kwargs)
        except subprocess.TimeoutExpired:
            return ApiResult(False, status=None, reason="request timed out", endpoint=endpoint)
        except UnicodeError:
            return ApiResult(False, reason="invalid UTF-8 response", endpoint=endpoint)
        except OSError as exc:
            return ApiResult(False, status=None, reason=f"gh unavailable: {type(exc).__name__}", endpoint=endpoint)
        if proc.returncode != 0:
            status_match = STATUS_RE.search(proc.stderr or "")
            status = int(status_match.group(1)) if status_match else None
            reason = "access denied/not found/rate limited" if status in {403, 404, 429} else "gh request failed"
            return ApiResult(False, status=status, reason=reason, endpoint=endpoint)
        if not proc.stdout.strip():
            return ApiResult(True, None, status=204, endpoint=endpoint)
        try:
            return ApiResult(True, json.loads(proc.stdout), status=200, endpoint=endpoint)
        except json.JSONDecodeError:
            return ApiResult(False, status=200, reason="invalid JSON response", endpoint=endpoint)


def _pages(value: Any) -> list[Any]:
    if isinstance(value, list):
        result: list[Any] = []
        for page in value:
            result.extend(page if isinstance(page, list) else [page])
        return result
    return [value] if value is not None else []


def _items(value: Any, key: str) -> list[dict[str, Any]]:
    """Flatten gh --paginate output and ordinary GitHub list envelopes."""
    items: list[dict[str, Any]] = []
    for page in _pages(value):
        if isinstance(page, dict) and isinstance(page.get(key), list):
            items.extend(item for item in page[key] if isinstance(item, dict))
        elif isinstance(page, dict):
            items.append(page)
    return items


def _status(result: ApiResult) -> dict[str, Any]:
    return {"ok": result.ok, "status": result.status, **({"reason": result.reason} if not result.ok else {})}


def _repo_ref(repo: dict[str, Any]) -> str:
    return str(repo.get("full_name") or f"{repo.get('owner', {}).get('login', '?')}/{repo.get('name', '?')}")


def _metadata_secret(item: dict[str, Any]) -> dict[str, Any]:
    return {key: item.get(key) for key in ("name", "updated_at", "created_at", "visibility", "selected_repositories_url") if key in item}


def _length_bucket(value: str) -> str:
    n = len(value)
    return "empty" if n == 0 else "1-15" if n < 16 else "16-63" if n < 64 else "64-255" if n < 256 else "256+"


def detect_variable(name: str, value: Any, scope: str) -> list[dict[str, Any]]:
    """Inspect a variable in memory; findings contain no value or digest."""
    text = value if isinstance(value, str) else str(value)
    findings: list[dict[str, Any]] = []
    if SENSITIVE_NAME_RE.search(name):
        findings.append({"rule": "sensitive_name", "severity": "medium", "scope": scope, "name": name, "value_present": bool(text), "length_bucket": _length_bucket(text)})
    if text and KNOWN_VALUE_RE.search(text):
        findings.append({"rule": "known_credential_shape", "severity": "high", "scope": scope, "name": name, "value_present": True, "length_bucket": _length_bucket(text)})
    return findings


def _finding_metadata(match: dict[str, Any], *, detector: str, name: str, scope: str, endpoint: str, value: str) -> dict[str, Any]:
    return {"rule": str(match.get("rule") or match.get("rule_id") or "detector_match"), "severity": str(match.get("severity") or "high"), "detector": detector, "scope": scope, "name": name, "endpoint": endpoint, "value_present": bool(value), "length_bucket": _length_bucket(value)}


def scan_text(name: str, value: Any, scope: str, endpoint: str = "", repo: str = "", binary: Path | None = None) -> list[dict[str, Any]]:
    """Inspect a value in memory through builtin and optional qualified detectors."""
    endpoint = endpoint or name
    findings = detect_variable(name, value, scope)
    for finding in findings:
        finding.update({"detector": "builtin", "endpoint": endpoint})
    if not isinstance(value, str) or not value:
        return findings
    source = f"{name}={json.dumps(value, ensure_ascii=False)}"
    for match in core_scan_text(source, endpoint, repo or scope):
        if isinstance(match, dict):
            findings.append(_finding_metadata(match, detector="core", name=name, scope=scope, endpoint=endpoint, value=value))
    if binary is None:
        return findings
    if gitleaks_runtime is None:
        findings.append({"rule": "variable_inspection_failed", "severity": "unknown", "detector": "gitleaks", "scope": scope, "name": name, "endpoint": endpoint, "inspection": "unknown", "detail": "gitleaks runtime unavailable", "value_present": True, "length_bucket": _length_bucket(value)})
        return findings
    try:
        matches, _coverage = gitleaks_runtime.scan_string(binary, source, repo or scope, path=endpoint)
    except Exception as exc:
        findings.append({"rule": "variable_inspection_failed", "severity": "unknown", "detector": "gitleaks", "scope": scope, "name": name, "endpoint": endpoint, "inspection": "unknown", "detail": type(exc).__name__, "value_present": True, "length_bucket": _length_bucket(value)})
        return findings
    for match in matches or []:
        if isinstance(match, dict):
            findings.append(_finding_metadata(match, detector="gitleaks", name=name, scope=scope, endpoint=endpoint, value=value))
    return findings


def detector(binary: str | Path) -> Callable[[str, Any, str, str, str], list[dict[str, Any]]]:
    """Verify the qualified scanner once and return a value-only detector hook."""
    if gitleaks_runtime is None:
        raise RuntimeError("gitleaks runtime unavailable")
    binary_path = Path(binary).resolve()
    gitleaks_runtime.verify_gitleaks(binary_path)

    def inspect(name: str, value: Any, scope: str, endpoint: str, repo: str) -> list[dict[str, Any]]:
        return scan_text(name, value, scope, endpoint=endpoint, repo=repo, binary=binary_path)

    return inspect


class ExposureScanner:
    def __init__(self, client: GhClient, org: str = "Agoragentic", user: str = "rhein1", scan_text_hook: Callable[[str, Any, str, str, str], list[dict[str, Any]]] | None = None) -> None:
        if scan_text_hook is None:
            binary = ROOT / ".cache" / "qualified" / ("gitleaks.exe" if os.name == "nt" else "gitleaks")
            scan_text_hook = detector(binary)
        self.client, self.org, self.user, self.scan_text = client, org, user, scan_text_hook
        self.coverage: list[dict[str, Any]] = []
        self.unknowns: list[dict[str, Any]] = []

    def call(self, endpoint: str, *, paginate: bool = False) -> Any:
        result = self.client.get(endpoint, paginate=paginate)
        self.coverage.append({"endpoint": endpoint, **_status(result)})
        if not result.ok:
            self.unknowns.append({"endpoint": endpoint, "status": result.status, "reason": result.reason or "unknown"})
            return None
        return result.data

    def inventory(self) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        org_meta = self.call(f"orgs/{self.org}")
        owner_meta = self.call(f"users/{self.user}")
        membership = self.client.get(f"orgs/{self.org}/members/{self.user}")
        self.coverage.append({"endpoint": f"orgs/{self.org}/members/{self.user}", **_status(membership), "membership": membership.ok and membership.status == 204})
        if not membership.ok:
            self.unknowns.append({"endpoint": membership.endpoint, "status": membership.status, "reason": membership.reason or "unknown"})

        org_repos = _pages(self.call(f"orgs/{self.org}/repos?type=all&per_page=100", paginate=True))
        public_user_repos = _pages(self.call(f"users/{self.user}/repos?type=all&per_page=100", paginate=True))
        identity = self.call("user")
        owned_repos: list[dict[str, Any]] = list(public_user_repos)
        if isinstance(identity, dict) and identity.get("login", "").lower() == self.user.lower():
            owned_repos.extend(_pages(self.call("user/repos?affiliation=owner&visibility=all&per_page=100", paginate=True)))
        else:
            self.unknowns.append({"endpoint": "user/repos?affiliation=owner", "status": None, "reason": "authenticated identity is not the requested owner; private owner repos may be unavailable"})

        seen: dict[tuple[str, str], dict[str, Any]] = {}
        for repo in org_repos + owned_repos:
            if not isinstance(repo, dict):
                continue
            owner = str(repo.get("owner", {}).get("login", ""))
            if owner.lower() not in {self.org.lower(), self.user.lower()}:
                continue
            key = (owner.lower(), str(repo.get("name", "")).lower())
            seen[key] = repo
        validation = {
            "organization": {"login": org_meta.get("login") if isinstance(org_meta, dict) else self.org, "id": org_meta.get("id") if isinstance(org_meta, dict) else None},
            "requested_user": {"login": owner_meta.get("login") if isinstance(owner_meta, dict) else self.user, "id": owner_meta.get("id") if isinstance(owner_meta, dict) else None},
            "authenticated_user": {"login": identity.get("login"), "id": identity.get("id")} if isinstance(identity, dict) else None,
            "org_membership": membership.ok and membership.status == 204,
            "counts": {"org_endpoint": len(org_repos), "user_public_endpoint": len(public_user_repos), "deduplicated_owned_scope": len(seen)},
        }
        return list(seen.values()), validation

    def _list_metadata(self, endpoint: str, key: str) -> list[dict[str, Any]]:
        return [_metadata_secret(x) for x in _items(self.call(endpoint, paginate=True), key) if isinstance(x, dict)]

    def scan_repo(self, repo: dict[str, Any]) -> dict[str, Any]:
        owner, name = repo.get("owner", {}).get("login"), repo.get("name")
        ref = _repo_ref(repo)
        base = f"repos/{quote(str(owner), safe='')}/{quote(str(name), safe='')}"
        settings = self.call(base)
        actions = self.call(base + "/actions/permissions")
        workflow_permissions = self.call(base + "/actions/permissions/workflow")
        alerts_raw = self.call(base + "/secret-scanning/alerts?per_page=100", paginate=True)
        alerts = None if alerts_raw is None else [
            {key: alert.get(key) for key in ("number", "created_at", "updated_at", "state", "resolution", "secret_type", "secret_type_display_name", "html_url") if key in alert}
            for alert in _items(alerts_raw, "alerts")
        ]
        environments = _items(self.call(base + "/environments?per_page=100", paginate=True), "environments")
        env_rows: list[dict[str, Any]] = []
        for env in environments:
            if not env.get("name"):
                continue
            env_name = str(env["name"])
            enc = quote(env_name, safe="")
            detail = self.call(base + f"/environments/{enc}")
            branch_policies = self.call(base + f"/environments/{enc}/deployment-branch-policies?per_page=100", paginate=True)
            env_rows.append({
                "name": env_name,
                "protection": {key: detail.get(key) for key in ("protection_rules", "deployment_branch_policy") if isinstance(detail, dict) and key in detail},
                "deployment_branch_policies": None if branch_policies is None else _items(branch_policies, "branch_policies"),
                "secrets": self._list_metadata(base + f"/environments/{enc}/secrets?per_page=100", "secrets"),
                "variables": self._variables(base + f"/environments/{enc}/variables?per_page=100", f"environment:{env_name}", ref),
            })
        variables = self._variables(base + "/actions/variables?per_page=100", "repository", ref)
        return {
            "full_name": ref,
            "metadata": {key: settings.get(key) for key in ("id", "node_id", "visibility", "private", "archived", "fork", "default_branch", "security_and_analysis", "has_actions") if isinstance(settings, dict) and key in settings},
            "actions_permissions": actions if isinstance(actions, dict) else None,
            "workflow_permissions": workflow_permissions if isinstance(workflow_permissions, dict) else None,
            "secret_scanning_alerts": alerts,
            "secrets": self._list_metadata(base + "/actions/secrets?per_page=100", "secrets"),
            "variables": variables,
            "environments": env_rows,
        }

    def _variables(self, endpoint: str, scope: str, repo: str = "") -> dict[str, Any]:
        raw = _items(self.call(endpoint, paginate=True), "variables")
        names: list[dict[str, Any]] = []
        findings: list[dict[str, Any]] = []
        for item in raw:
            if not isinstance(item, dict) or not item.get("name"):
                continue
            name = str(item["name"])
            names.append({key: item.get(key) for key in ("name", "created_at", "updated_at") if key in item})
            if "value" not in item or not isinstance(item.get("value"), str):
                self.unknowns.append({"endpoint": endpoint, "status": 200, "reason": "variable value unavailable for inspection"})
                findings.append({"rule": "variable_inspection_failed", "severity": "unknown", "scope": scope, "name": name, "endpoint": endpoint, "inspection": "unknown", "detail": "variable value unavailable for inspection", "value_present": False, "length_bucket": "unknown"})
                continue
            # The value is intentionally consumed only here and never copied to output.
            variable_findings = self.scan_text(name, item["value"], scope, endpoint, repo)
            findings.extend(variable_findings)
            if any(finding.get("rule") == "variable_inspection_failed" for finding in variable_findings):
                self.unknowns.append({
                    "endpoint": endpoint,
                    "status": 200,
                    "reason": "variable detector incomplete",
                })
        return {"metadata": names, "detector": {"version": "builtin-1", "findings": findings}}

    def scan(self) -> dict[str, Any]:
        repos, validation = self.inventory()
        # Read-only per-repository calls are independent; bounded concurrency
        # keeps a large owner inventory from serially stalling on one endpoint.
        with ThreadPoolExecutor(max_workers=8) as pool:
            rows = list(pool.map(self.scan_repo, repos))
        org_controls = {
            "actions_permissions": self.call(f"orgs/{self.org}/actions/permissions"),
            "workflow_permissions": self.call(f"orgs/{self.org}/actions/permissions/workflow"),
            "secrets": self._list_metadata(f"orgs/{self.org}/actions/secrets?per_page=100", "secrets"),
            "variables": self._variables(f"orgs/{self.org}/actions/variables?per_page=100", "organization", f"{self.org}/organization"),
        }
        findings: list[dict[str, Any]] = []
        for row in rows:
            findings.extend(row.get("variables", {}).get("detector", {}).get("findings", []))
            for env in row.get("environments", []):
                findings.extend(env.get("variables", {}).get("detector", {}).get("findings", []))
        findings.extend(org_controls["variables"]["detector"]["findings"])
        by_severity: dict[str, int] = {}
        by_rule: dict[str, int] = {}
        by_endpoint: dict[str, int] = {}
        for finding in findings:
            severity = finding.get("severity", "unknown")
            rule = finding.get("rule", "unknown")
            endpoint = finding.get("endpoint", "unknown")
            by_severity[severity] = by_severity.get(severity, 0) + 1
            by_rule[rule] = by_rule.get(rule, 0) + 1
            by_endpoint[endpoint] = by_endpoint.get(endpoint, 0) + 1
        unknown_by_endpoint: dict[str, int] = {}
        for unknown in self.unknowns:
            endpoint = unknown.get("endpoint", "unknown")
            unknown_by_endpoint[endpoint] = unknown_by_endpoint.get(endpoint, 0) + 1
        return {
            "schema": "agoragentic.github.repo-exposure.v1",
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "scope": {"organization": self.org, "user": self.user, "archived_and_forks": True, "secret_values": "not_collected", "mutations": False},
            "inventory_validation": validation,
            "organization_controls": org_controls,
            "coverage": self.coverage,
            "unknowns": self.unknowns,
            "repositories": rows,
            "summary": {"repositories_scanned": len(rows), "repositories_with_unknowns": len({"/".join(x.get("endpoint", "").split("/")[:3]) for x in self.unknowns if x.get("endpoint", "").startswith("repos/")}), "unknown_count": len(self.unknowns), "risk_counts": {"total": len(findings), "by_severity": by_severity, "by_rule": by_rule, "by_endpoint": by_endpoint}, "unknowns_by_endpoint": unknown_by_endpoint},
        }


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read-only GitHub repository exposure inventory")
    parser.add_argument("--org", default="Agoragentic")
    parser.add_argument("--user", default="rhein1")
    parser.add_argument("--output", default=str(Path(__file__).with_name("repo-exposure-report.json")))
    parser.add_argument("--gh-bin", default="gh")
    args = parser.parse_args(list(argv) if argv is not None else None)
    binary = gitleaks_runtime.ensure_gitleaks(ROOT / ".cache" / "qualified")
    report = ExposureScanner(GhClient(args.gh_bin), args.org, args.user, scan_text_hook=detector(binary)).scan()
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps({"output": str(output), "summary": report["summary"], "inventory_validation": report["inventory_validation"], "unknown_count": len(report["unknowns"])}, sort_keys=True))
    return 0 if not report["unknowns"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
