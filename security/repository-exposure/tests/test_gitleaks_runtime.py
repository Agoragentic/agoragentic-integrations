import json, os, random, string, subprocess, tempfile, unittest
from pathlib import Path
from gitleaks_runtime import ensure_gitleaks, scan_git, scan_directory, scan_string, verify_gitleaks
ROOT=Path(__file__).parents[1]

class RuntimeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.binary=ensure_gitleaks(ROOT/".cache"/"qualified")
        rng=random.Random(20261202)
        cls.key="gh"+"p_"+"".join(rng.choice(string.ascii_letters+string.digits) for _ in range(36))
    def test_deleted_key_is_found_in_history_despite_repo_suppressions(self):
        with tempfile.TemporaryDirectory() as d:
            repo=Path(d)/"odd repo [1]"
            repo.mkdir()
            def git(*args):
                return subprocess.run(["git","-c","commit.gpgsign=false","-c","user.email=a@b.invalid","-c","user.name=fixture",*args],cwd=repo,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            git("init")
            (repo/"secret.txt").write_text('GITHUB_TOKEN="'+self.key+'" # gitleaks:allow\n')
            (repo/".gitleaks.toml").write_text('[allowlist]\npaths=[".*"]\n')
            (repo/".gitleaksignore").write_text('*\n')
            git("add",".");git("commit","-m","fixture")
            (repo/"secret.txt").unlink()
            git("add","-u");git("commit","-m","remove")
            rows,cov=scan_git(self.binary,repo,"fixture/repo")
            self.assertEqual(cov["status"],"completed")
            self.assertTrue(any(r["rule"]=="github-pat" and r.get("commit") for r in rows))
            self.assertNotIn(self.key,json.dumps(rows))
            current,_=scan_directory(self.binary,repo,"fixture/repo")
            self.assertFalse(any(r["rule"]=="github-pat" for r in current))
            mirror=Path(d)/"mirror.git"
            subprocess.run(["git","clone","--mirror",str(repo),str(mirror)],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            mirrored,coverage=scan_git(self.binary,mirror,"fixture/repo")
            self.assertTrue(any(r["rule"]=="github-pat" for r in mirrored))
            self.assertTrue(coverage["allRefs"])
    def test_stdin_finds_key_and_redacts_raw_values(self):
        rows,cov=scan_string(self.binary,'TOKEN="'+self.key+'"',"fixture/repo","github:variables/EXAMPLE")
        self.assertTrue(rows)
        self.assertEqual(rows[0]["path"],"github:variables/EXAMPLE")
        self.assertNotIn(self.key,json.dumps(rows))
    def test_tool_errors_and_tampering_fail_closed(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(RuntimeError): scan_git(self.binary,Path(d),"fixture/repo")
            fake=Path(d)/"fake.exe";fake.write_bytes(b"not the official executable")
            with self.assertRaises(RuntimeError): verify_gitleaks(fake)
if __name__=="__main__": unittest.main()
