import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import audit_repositories


class AuditRepositoryTests(unittest.TestCase):
    def test_reused_mirror_records_refreshed_default_branch_head(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            mirror = output / "mirrors" / "Agoragentic__fixture.git"
            mirror.mkdir(parents=True)
            calls = []
            head = "a" * 40

            def fake_command(args, timeout=120):
                calls.append(args)
                if args[-3:] == ["remote", "get-url", "origin"]:
                    return SimpleNamespace(returncode=0, stdout="https://github.com/Agoragentic/fixture.git\n")
                if args[-4:] == ["fetch", "--prune", "--quiet", "origin"]:
                    return SimpleNamespace(returncode=0, stdout="")
                if args[-2:] == ["for-each-ref", "--format=%(objectname) %(refname)"]:
                    return SimpleNamespace(returncode=0, stdout=f"{head} refs/heads/main\n")
                if args[-2:] in (["check-ref-format", "refs/heads/main"], ["HEAD", "refs/heads/main"]):
                    return SimpleNamespace(returncode=0, stdout="")
                if args[-2:] in (["--verify", "refs/heads/main^{commit}"], ["--verify", "HEAD^{commit}"]):
                    return SimpleNamespace(returncode=0, stdout=f"{head}\n")
                raise AssertionError(args)

            row = {"nameWithOwner": "Agoragentic/fixture", "defaultBranchRef": {"name": "main"}}
            with patch.object(audit_repositories, "command", side_effect=fake_command):
                result = audit_repositories.mirror_repo(row, output)

            self.assertEqual(result["defaultBranch"], "main")
            self.assertEqual(result["head"], head)
            saved = json.loads((output / "acquisition" / "Agoragentic__fixture.json").read_text())
            self.assertEqual(saved["head"], head)
            update = ["symbolic-ref", "HEAD", "refs/heads/main"]
            self.assertEqual(sum(call[-3:] == update for call in calls), 1)
            self.assertEqual(calls[-1][-2:], ["--verify", "HEAD^{commit}"])

    def test_empty_mirror_has_no_default_branch_to_update(self):
        with tempfile.TemporaryDirectory() as directory:
            row = {"nameWithOwner": "Agoragentic/fixture", "defaultBranchRef": None}
            empty = SimpleNamespace(returncode=0, stdout="")
            with patch.object(audit_repositories, "command", return_value=empty) as run:
                result = audit_repositories.mirror_repo(row, Path(directory))
            self.assertEqual(result["status"], "empty")
            self.assertIsNone(result["head"])
            self.assertEqual(run.call_count, 2)


if __name__ == "__main__":
    unittest.main()
