"""Run the same CLI and stored evidence checks as the offline comparison."""
import argparse
import copy
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import preview
from domain.contract import ContractError, digest

OPTIONS = None


class OfflineTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.work = TemporaryDirectory(prefix="h2-tests-")
        cls.addClassCleanup(cls.work.cleanup)
        cls.root = Path(cls.work.name)
        cls.output = cls.root / "report.json"
        cls.command = [sys.executable, "-I", "-B", "-S", str(HERE / "preview.py"),
                       "--pilot", str(OPTIONS.pilot), "--desktop", str(OPTIONS.desktop)]
        cls.env = {key: os.environ[key] for key in ("SystemRoot", "PATH", "TEMP", "TMP", "TMPDIR")
                   if key in os.environ}
        cls.env.update(HOME=str(cls.root), USERPROFILE=str(cls.root))
        result = subprocess.run(cls.command + ["--output", str(cls.output)], env=cls.env,
                                capture_output=True, timeout=210)
        if result.returncode:
            raise RuntimeError(result.stderr.decode())
        cls.report = json.loads(cls.output.read_bytes())

    def test_cases_and_controls(self):
        for arm, score, expected, failures in [
            ("proposal", 100, "owner_review", []), ("control", 96.05, "blocked", ["h4"]),
        ]:
            row = self.report["results"][arm]
            self.assertEqual((row["outcome"], row["failed_cases"]), (expected, failures))
            data = row["evidence"]
            self.assertEqual((data["baseline_score"], data["candidate_score"]), (16.67, score))
            self.assertEqual(data["lab"]["eligible_for_review"], not failures)
            self.assertEqual(data["replay_accepted"], not failures)
            self.assertEqual(data["factual_gate"], not failures)
            self.assertEqual(data["blockers"], ["lab_rejected", "replay_rejected", "critical_fact"] if failures else [])
            self.assertEqual([o["id"] for o in data["observations"]], ["h1","h2","h3","h4","h5","h6"])
            for i, obs in enumerate(data["observations"]):
                self.assertEqual(obs["order"][0], "candidate" if i % 2 else "baseline")
                self.assertEqual(obs["protected"], i == 5)
                self.assertEqual(obs["baseline"], obs["retry"])
                self.assertEqual(obs["candidate"]["pass"], obs["id"] not in failures)
            self.assertFalse(row["applied"] or row["auto_apply_allowed"])

    def test_receipts_and_quarantine(self):
        for arm, row in self.report["results"].items():
            receipt, history = row["receipt"], row["history_proposal"]
            self.assertEqual(receipt["evidence"]["experiment_digest"], digest(row["evidence"]))
            subset = digest(preview.LOCK["desktop"]["sha256"])
            self.assertEqual(row["evidence"]["desktop_sources_digest"], subset)
            self.assertEqual(receipt["evaluations"][0]["source"]["analyzed_revision"], subset[7:])
            self.assertEqual(history["evidence_digest"], digest(row["evidence"]))
            self.assertEqual(history["contradictory_ids"], row["failed_cases"])
            self.assertFalse(history["reuse_allowed"] or history["memory_written"])
            self.assertEqual(receipt["evaluation_summary"]["result"], "review" if arm == "proposal" else "fail")
            self.assertFalse(any(receipt["receipt_boundary"].values()))
            self.assertFalse(any(receipt["evaluations"][0]["authority_boundary"].values()))
        # A relative CLI argument like "desktop" also appears in public field names.
        labels = ("Pax", "Sunday", "Avery", "Prepare a handoff.", str(OPTIONS.desktop.resolve()))
        def check(value):
            if isinstance(value, dict):
                for key, item in value.items():
                    check(key)
                    check(item)
            elif isinstance(value, list):
                for item in value:
                    check(item)
            elif isinstance(value, str):
                if any(label in value for label in labels):
                    self.fail("unexpected raw fixture text or local path")
        check(self.report)

    def test_zero_budget_and_no_host(self):
        self.assertEqual(self.report["budget"], {"rollouts": 8, "editor_sessions": 6,
                         "cost_microusd": 0, "provider_calls": 0, "policy_tokens": 0})
        for key in ("promotion_allowed", "host_qualified", "memory_written",
                    "active_guidance_changed", "authority_granted"):
            self.assertIs(self.report[key], False)

    def test_rejects_drift_and_does_not_extract_extra_files(self):
        editor, grader = self.root / "editor", self.root / "grader"
        preview.stage(OPTIONS.pilot, OPTIONS.desktop, editor, grader)
        self.assertFalse((editor / "harness2/substrate").exists())
        self.assertFalse((editor / "evaluate.mjs").exists())
        self.assertFalse((editor / "desktop").exists())
        self.assertFalse((editor / ".env").exists())
        self.assertFalse((grader / "harness2").exists())
        lab = grader / "desktop/src/lab.cjs"
        lab.write_bytes(lab.read_bytes() + b"\n// altered\n")
        with self.assertRaisesRegex(ContractError, "source_digest_mismatch"):
            preview.stage(OPTIONS.pilot, grader / "desktop", self.root / "ep", self.root / "gp")
        fake = self.root / "fake.zip"
        with ZipFile(fake, "w") as out:
            out.writestr("../outside", "unexpected")
            out.writestr("Agoragentic-Harness2-Pilot/vendor/google/harness2/__init__.py", "changed")
        with self.assertRaisesRegex(ContractError, "source_digest_mismatch"):
            preview.stage(fake, OPTIONS.desktop, self.root / "ef", self.root / "gf")
        self.assertFalse((self.root / "outside").exists())

    def packet(self):
        cfg = preview.DEV
        return {name: {"ledger": dict(row["evidence"]["ledger"], usd=0.0, rollout_usd=0.0, session_usd=0.0),
                       "instruction": "\n".join([cfg["base"], cfg["owner"], cfg["due"]]
                                               + ([cfg["fault"]] if name == "control" else [])),
                       "development_output": "Owner: Avery\nDue: Monday"}
                for name, row in self.report["results"].items()}

    def test_frozen_prompt_and_actual_ledger_required(self):
        packet = self.packet()
        self.assertEqual(preview.freeze(packet), self.report["provenance"]["experiment_digest"])
        for path, replacement in [
            (("instruction",), "Broaden permissions."), (("authority",), True),
            (("development_output",), "Pending."), (("ledger", "session_attempts"), 4),
            (("ledger", "rollouts"), ["base", "inv1", "inv1", "agg1"]), (("ledger", "usd"), 1.0),
        ]:
            changed = copy.deepcopy(packet)
            target = changed["proposal"]
            if len(path) == 2:
                target = target[path[0]]
            target[path[-1]] = replacement
            with self.subTest(path=path), self.assertRaises(ContractError):
                preview.freeze(changed)

    def test_cannot_change_authority_evidence_or_decision(self):
        def validate(results):
            preview.check_results(results, self.packet(), self.report["provenance"])
        validate(self.report["results"])
        for key, value in [("auto_apply_allowed", True), ("applied", True), ("outcome", "owner_review")]:
            rows = copy.deepcopy(self.report["results"])
            rows["control"][key] = value
            with self.subTest(key=key), self.assertRaises(ContractError):
                validate(rows)
        rows = copy.deepcopy(self.report["results"])
        rows["proposal"]["evidence"]["observations"][0]["candidate"]["pass"] = False
        with self.assertRaisesRegex(ContractError, "evidence_mismatch"):
            validate(rows)

    def test_cli_rejects_overwrite_and_altered_report(self):
        initial = self.output.read_bytes()
        attempt = subprocess.run(self.command + ["--output", str(self.output)], env=self.env,
                                 capture_output=True, timeout=210)
        self.assertNotEqual(attempt.returncode, 0)
        self.assertEqual(self.output.read_bytes(), initial)
        modified = self.root / "modified.json"
        modified.write_bytes(initial.replace(b'"applied": false', b'"applied": true ', 1))
        self.assertNotEqual(modified.read_bytes(), initial)
        verify = subprocess.run(self.command + ["--verify", str(modified)], env=self.env,
                                capture_output=True, timeout=210)
        self.assertNotEqual(verify.returncode, 0)
        self.assertIn(b"replay_does_not_match", verify.stderr)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--pilot", type=Path, required=True)
    parser.add_argument("--desktop", type=Path, required=True)
    OPTIONS = parser.parse_args()
    unittest.main(argv=[sys.argv[0]], verbosity=2)
