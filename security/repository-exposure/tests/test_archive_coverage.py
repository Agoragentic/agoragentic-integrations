"""Offline behavior checks for portable npm package coverage."""
import gzip
import json
from pathlib import Path
import random
import string
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zlib

from archive_coverage import ArchiveScan, END, GZIP_HEADER, members
from ci_check import check_change
from gitleaks_runtime import ensure_gitleaks


def header(name, size, kind=b"0"):
    # Reproduce the portable ustar layout without npm or any package scripts.
    buf = bytearray(512)
    buf[:len(name)] = name.encode("ascii")
    buf[100:108] = b"000644 \0"
    buf[124:136] = ("%010o \0" % size).encode()
    buf[136:148] = b"3560116604 \0"
    buf[148:156] = b" " * 8
    buf[156:157] = kind
    buf[257:265] = b"ustar\x0000"
    buf[329:345] = b"000000 \0" * 2
    buf[148:156] = ("%06o \0" % sum(buf)).encode()
    return bytes(buf)


def entry(name="package/index.js", content=b"safe\n", kind=b"0"):
    return header(name, len(content), kind) + content + bytes(-len(content) % 512)


def package(raw):
    # Python 3.11/3.12 may use a platform-specific gzip OS marker.
    return GZIP_HEADER + gzip.compress(raw, compresslevel=9, mtime=0)[10:]


class FormatTests(unittest.TestCase):
    def test_complete_members_only(self):
        blob = package(entry() + entry("package/docs/info", b"more") + END)
        self.assertEqual(list(members(blob)), [
            ("package/index.js", "safe\n"), ("package/docs/info", "more")])
        with patch("archive_coverage.MAX_MEMBERS", 1), self.assertRaises(ValueError):
            list(members(blob))
        with patch("archive_coverage.MAX_FILE", 1024), self.assertRaises(ValueError):
            list(members(blob))

    def test_incomplete_or_unsupported_fails_closed(self):
        block = entry()
        bad_padding = block[:-1] + b"x"
        for index, raw in enumerate([
            END, block, block + END[:512], block + END + END,
            block + END + block + END, bad_padding + END,
            b"p" + block[1:123] + b"x" + block[124:] + END,
            block + block + END, block + entry("package/INDEX.js") + END,
            block + entry("package/index.js/nested") + END,
            *[entry(path) + END for path in ("/package/file", "package/../x",
                "package/./a", "package//a", "package/a\\b", "other/file", "package/a.tgz")],
            *[entry(kind=k) + END for k in (b"1", b"2", b"3", b"4", b"5", b"6", b"x", b"g", b"L")],
            *[entry(content=v) + END for v in (b"\0", b"\xff", b"version https://git-lfs.github.com/spec/v1\n")],
        ]):
            with self.subTest(case=index), self.assertRaises(ValueError):
                list(members(package(raw)))
        ok = package(block + END)
        for blob in (ok[:-1], ok + b"x", ok + ok, ok[:-6] + b"badcrc", b"plain text"):
            with self.assertRaises((ValueError, zlib.error)):
                list(members(blob))

    def test_scanner_failure_and_limits_cannot_grant_coverage(self):
        work = ArchiveScan(None, "fixture/repo")
        blob = package(entry() + END)
        with patch("archive_coverage.scan_string", return_value=([], {"status": "partial"})):
            with self.assertRaises(ValueError):
                work.inspect("pkg.tgz", b"version", blob)
        self.assertFalse(work.scans)
        for limit in ("MAX_VERSIONS", "MAX_TOTAL"):
            with patch("archive_coverage." + limit, 0), self.assertRaises(ValueError):
                ArchiveScan(None, "fixture/repo").inspect("pkg.tgz", b"version", blob)


class ChangeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.binary = ensure_gitleaks(Path(__file__).parents[1] / ".cache" / "qualified")

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.git("init", "-q")
        self.git("config", "core.autocrlf", "false")
        self.archive = self.root / "fixture.tgz"

    def git(self, *args):
        return subprocess.run(["git", "-c", "commit.gpgsign=false", "-c", "user.name=fixture",
                               "-c", "user.email=test@example.invalid", *args], cwd=self.root,
                              capture_output=True, check=True).stdout.decode().strip()

    def commit(self, content=None):
        if content is not None:
            self.archive.write_bytes(package(entry(content=content) + END))
        self.git("add", "--", ".")
        self.git("commit", "-qm", "synthetic")
        return self.git("rev-parse", "HEAD")

    def scan(self, base, head):
        return check_change(self.root, "fixture/repo", base, head, self.binary)

    def test_clean_change_and_other_binary(self):
        base = self.commit(b"original")
        head = self.commit(b"updated")
        result = self.scan(base, head)
        self.assertTrue(result["passed"])
        self.assertEqual(result["coverage"]["archives"], {"versions": 2, "members": 2, "bytes": 15})
        (self.root / "unknown.bin").write_bytes(b"\0")
        incomplete = self.scan(base, self.commit())
        self.assertFalse(incomplete["passed"])
        self.assertTrue(incomplete["partial"])

    def test_bad_base_or_head_is_not_treated_as_text(self):
        good = self.commit(b"original")
        self.archive.write_bytes(b"not a package")
        bad = self.commit()
        clean = self.commit(b"updated")
        for pair in ((good, bad), (bad, clean)):
            with self.assertRaises(ValueError):
                self.scan(*pair)

    def test_new_member_finding_and_base_identity(self):
        existing = "0x" + "1" * 40
        added = "0x" + "2" * 40
        base = self.commit(existing.encode())
        self.assertTrue(self.scan(base, self.commit((existing + "\n").encode()))["passed"])
        report = self.scan(base, self.commit(added.encode()))
        self.assertFalse(report["passed"])
        self.assertTrue(any(r["rule"].startswith("public-wallet") for r in report["findings"]))
        self.assertNotIn(added, json.dumps(report))

    def check_archive_history(self, *, restore):
        existing = ("0x" + "1" * 40).encode()
        added = ("0x" + "2" * 40).encode()
        base = self.commit(existing)
        for introduced in (False, True):
            with self.subTest(introduced=introduced):
                self.commit(existing + b"\n" + (added if introduced else b"updated"))
                if restore:
                    head = self.commit(existing)
                else:
                    self.archive.unlink()
                    head = self.commit()
                report = self.scan(base, head)
                self.assertFalse(report["partial"])
                self.assertEqual(report["passed"], not introduced)
                self.assertEqual(report["counts"]["blocking"], int(introduced))
                self.assertEqual(report["coverage"]["base"].get("packageArchives"), 1)
                self.assertNotIn(existing.decode(), json.dumps(report))
                self.assertNotIn(added.decode(), json.dumps(report))

    def test_modified_then_restored_archive_uses_base(self):
        self.check_archive_history(restore=True)

    def test_modified_then_deleted_archive_uses_base(self):
        self.check_archive_history(restore=False)

    def test_intermediate_package_removed_before_head(self):
        (self.root / "plain.txt").write_text("original")
        base = self.commit()
        rng = random.Random(7)
        fixture = "gh" + "p_" + "".join(rng.choices(string.ascii_letters + string.digits, k=36))
        self.commit(('GITHUB_TOKEN="' + fixture + '"').encode())
        self.archive.unlink()
        report = self.scan(base, self.commit())
        self.assertFalse(report["passed"])
        self.assertTrue(any(r["rule"] == "github-pat" for r in report["findings"]))
        self.assertNotIn(fixture, json.dumps(report))
