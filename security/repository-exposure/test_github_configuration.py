import json
import random
import string
import unittest
from pathlib import Path
from unittest.mock import patch

from github_configuration import ApiResult, ExposureScanner, detector, detect_variable


class FakeClient:
    def __init__(self, responses):
        self.responses = responses
        self.calls = []

    def get(self, endpoint, *, paginate=False):
        self.calls.append((endpoint, paginate))
        value = self.responses.get(endpoint)
        if isinstance(value, ApiResult):
            return value
        return ApiResult(True, value, status=200, endpoint=endpoint)


def base_responses():
    return {
        "orgs/Agoragentic": {"login": "Agoragentic", "id": 1},
        "users/rhein1": {"login": "rhein1", "id": 2},
        "orgs/Agoragentic/members/rhein1": ApiResult(True, None, status=204, endpoint="membership"),
        "orgs/Agoragentic/repos?type=all&per_page=100": [[{"full_name": "Agoragentic/a", "name": "a", "owner": {"login": "Agoragentic"}, "archived": True, "fork": True}]],
        "users/rhein1/repos?type=all&per_page=100": [[{"full_name": "rhein1/p", "name": "p", "owner": {"login": "rhein1"}}]],
        "user": {"login": "other", "id": 9},
        "repos/Agoragentic/a": {"id": 3, "visibility": "private", "archived": True, "fork": True, "security_and_analysis": {"secret_scanning": {"status": "enabled"}}},
        "repos/Agoragentic/a/actions/permissions": {"enabled": True, "allowed_actions": "selected"},
        "repos/Agoragentic/a/environments?per_page=100": {"environments": [{"name": "prod"}]},
        "repos/Agoragentic/a/environments/prod": {"protection_rules": [{"type": "required_reviewers"}], "deployment_branch_policy": {"protected_branches": True}},
        "repos/Agoragentic/a/actions/secrets?per_page=100": {"secrets": [{"name": "DEPLOY_TOKEN", "updated_at": "now"}]},
        "repos/Agoragentic/a/actions/variables?per_page=100": {"variables": [{"name": "API_TOKEN", "value": "ghp_not-for-output"}]},
        "repos/Agoragentic/a/environments/prod/secrets?per_page=100": {"secrets": [{"name": "PROD_KEY"}]},
        "repos/Agoragentic/a/environments/prod/variables?per_page=100": {"variables": [{"name": "MODE", "value": "safe"}]},
    }


class ExposureTests(unittest.TestCase):
    def test_gh_client_decodes_utf8_subprocess_output(self):
        from github_configuration import GhClient

        completed = type("Completed", (), {"returncode": 0, "stdout": '{"login":"café"}', "stderr": ""})()
        with patch("github_configuration.subprocess.run", return_value=completed) as run:
            result = GhClient().get("user")
        self.assertTrue(result.ok)
        self.assertEqual(result.data["login"], "café")
        self.assertEqual(run.call_args.kwargs["encoding"], "utf-8")
        self.assertEqual(run.call_args.kwargs["errors"], "strict")

    def test_gh_client_marks_invalid_utf8_unknown(self):
        from github_configuration import GhClient

        with patch("github_configuration.subprocess.run", side_effect=UnicodeError):
            result = GhClient().get("user")
        self.assertFalse(result.ok)
        self.assertEqual(result.reason, "invalid UTF-8 response")

    def test_variable_detector_failure_counts_as_unknown(self):
        responses = base_responses()

        def incomplete(*_args):
            return [{
                "rule": "variable_inspection_failed",
                "severity": "unknown",
                "inspection": "unknown",
            }]

        scanner = ExposureScanner(FakeClient(responses), scan_text_hook=incomplete)
        report = scanner.scan()
        self.assertTrue(any(x["reason"] == "variable detector incomplete" for x in report["unknowns"]))
        self.assertGreaterEqual(report["summary"]["unknown_count"], 1)

    def test_inventory_includes_archived_forks_and_marks_private_owner_gap(self):
        scanner = ExposureScanner(FakeClient(base_responses()))
        report = scanner.scan()
        self.assertEqual(report["summary"]["repositories_scanned"], 2)
        self.assertTrue(report["repositories"][0]["metadata"]["archived"])
        self.assertTrue(report["repositories"][0]["metadata"]["fork"])
        self.assertEqual(report["repositories"][0]["environments"][0]["name"], "prod")
        self.assertTrue(any("private owner repos" in x["reason"] for x in report["unknowns"]))
        self.assertTrue(any(x["membership"] for x in report["coverage"] if x["endpoint"].startswith("orgs/Agoragentic/members")))

    def test_status_is_unknown_not_clear(self):
        responses = base_responses()
        responses["repos/Agoragentic/a/actions/permissions"] = ApiResult(False, status=403, reason="access denied/not found/rate limited", endpoint="actions")
        report = ExposureScanner(FakeClient(responses)).scan()
        self.assertTrue(any(x["status"] == 403 for x in report["unknowns"]))
        self.assertIsNone(report["repositories"][0]["actions_permissions"])

    def test_values_never_appear_in_findings_or_serialized_report(self):
        report = ExposureScanner(FakeClient(base_responses())).scan()
        serialized = json.dumps(report)
        self.assertNotIn("ghp_not-for-output", serialized)
        self.assertIn("API_TOKEN", serialized)
        self.assertIn("sensitive_name", serialized)
        self.assertNotIn("value", report["repositories"][0]["variables"]["metadata"][0])

    def test_detector_has_no_cryptographic_value(self):
        findings = detect_variable("SECRET_TOKEN", "super-secret-value", "repository")
        self.assertEqual(findings[0]["rule"], "sensitive_name")
        self.assertNotIn("super-secret-value", json.dumps(findings))

    def test_missing_variable_value_is_unknown(self):
        responses = base_responses()
        responses["repos/Agoragentic/a/actions/variables?per_page=100"] = {"variables": [{"name": "MISSING_VALUE"}]}
        report = ExposureScanner(FakeClient(responses)).scan()
        self.assertTrue(any(x["reason"] == "variable value unavailable for inspection" for x in report["unknowns"]))
        self.assertEqual(report["summary"]["risk_counts"]["by_severity"]["unknown"], 1)

    def test_summary_has_redacted_risk_and_endpoint_counts(self):
        report = ExposureScanner(FakeClient(base_responses())).scan()
        counts = report["summary"]["risk_counts"]
        self.assertGreaterEqual(counts["by_rule"]["sensitive_name"], 1)
        self.assertIn("repos/Agoragentic/a/actions/variables?per_page=100", counts["by_endpoint"])
        self.assertNotIn("ghp_not-for-output", json.dumps(report["summary"]))

    def test_verified_gitleaks_bridge_is_redacted_and_source_bound(self):
        from gitleaks_runtime import ensure_gitleaks
        binary = ensure_gitleaks(Path(__file__).with_name(".cache") / "qualified")
        rng = random.Random(20261202)
        value = "ghp_" + "".join(rng.choice(string.ascii_letters + string.digits) for _ in range(36))
        findings = detector(binary)("DEPLOY_VALUE", value, "repository", "repos/Agoragentic/synthetic/actions/variables?per_page=100", "Agoragentic/synthetic")
        self.assertTrue(any(x["detector"] == "gitleaks" and x["rule"] == "github-pat" for x in findings))
        self.assertTrue(all(x["endpoint"].startswith("repos/Agoragentic/synthetic/") for x in findings))
        self.assertNotIn(value, json.dumps(findings))


if __name__ == "__main__":
    unittest.main()
