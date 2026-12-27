"""Regression checks for the isolated family release inputs."""

import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest

import family_sdk_candidates as candidate


class ProvenanceTests(unittest.TestCase):
    def test_merge_identity_survives_shallow_checkout(self):
        headers = b"tree t\nparent b\nparent h\n\nparent ignored\n"
        pull = {"base": {"sha": "b"}, "head": {"sha": "h"}}
        self.assertEqual(candidate.provenance("m", headers, pull), {
            "source": "m", "source_tree": "t", "parents": ["b", "h"],
            "pr_base": "b", "pr_head": "h",
        })
        for wrong in (b"tree t\nparent h\nparent b", b"tree t\nparent b\nparent old"):
            with self.assertRaisesRegex(ValueError, "merge parents"):
                candidate.provenance("m", wrong, pull)


class CandidateTests(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.work = Path(scratch.name).resolve()
        candidate.stage(self.work)
        self.stable = self.work / "sdk/stable"

    def test_stable_assembler_rejects_changed_client_and_declarations(self):
        candidate.prepare(self.work)
        for name in ("families.js", "families.d.ts"):
            with self.subTest(name=name), TemporaryDirectory() as target:
                file = self.work / "sdk/node" / name
                original = file.read_bytes()
                file.write_bytes(original + b"\n")
                result = subprocess.run([
                    "node", "--input-type=module", "-e",
                    "import {assembleStable} from './assemble.mjs'; assembleStable(process.argv[1], 'node');",
                    target,
                ], cwd=self.stable, capture_output=True, text=True)
                file.write_bytes(original)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("shared source changed: node/" + name, result.stderr)

    def test_old_wrapper_dependency_is_rejected(self):
        path = self.stable / "agent-os-cli/package.json"
        wrapper = json.loads(candidate.read(path))
        wrapper["dependencies"]["agoragentic"] = "^1.8.0"
        candidate.write(path, json.dumps(wrapper))
        with self.assertRaisesRegex(ValueError, "Review the wrapper"):
            candidate.prepare(self.work)

    def test_changed_python_version_is_rejected(self):
        metadata = self.work / "sdk/python/pyproject.toml"
        candidate.write(metadata, candidate.read(metadata).replace("1.8.0", "1.7.9"))
        with self.assertRaisesRegex(ValueError, "Unexpected source"):
            candidate.prepare(self.work)


if __name__ == "__main__":
    unittest.main(verbosity=2)
