import inspect,json,random,string,subprocess,tempfile,unittest
from unittest.mock import patch
from pathlib import Path
from ci_check import check_change
from gitleaks_runtime import ensure_gitleaks
from repo_exposure_checker import scan_text
ROOT=Path(__file__).parents[1]

class ChangeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls): cls.binary=ensure_gitleaks(ROOT/'.cache'/'qualified')
    def test_new_wallet_needs_base_review_and_existing_wallet_does_not(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            def git(*args):
                p=subprocess.run(['git','-c','commit.gpgsign=false','-c','user.name=fixture','-c','user.email=a@b.invalid',*args],cwd=root,capture_output=True,check=True)
                return p.stdout.decode().strip()
            def commit(): git('add','.');git('commit','-m','fixture');return git('rev-parse','HEAD')
            git('init')
            wallet='0x'+'1'*40
            (root/'wallet.json').write_text(json.dumps({'wallet':wallet}))
            base=commit()
            (root/'note.txt').write_text('Safe new text')
            safe=commit()
            self.assertTrue(check_change(root,'fixture/repo',base,safe,self.binary)['passed'])
            changed='0x'+'2'*40
            (root/'wallet.json').write_text(json.dumps({'wallet':changed}))
            entry=scan_text('wallet='+changed,'wallet.json','fixture/repo')[0]
            (root/'.agoragentic').mkdir()
            (root/'.agoragentic/exposure-allowlist.json').write_text(json.dumps([{**entry,'reason':'not approved in base yet'}]))
            head=commit()
            result=check_change(root,'fixture/repo',safe,head,self.binary)
            self.assertFalse(result['passed'])
            self.assertTrue(any(r['rule'].startswith('public-wallet') for r in result['findings']))
            self.assertNotIn(changed,json.dumps(result))
            # Critical guard mutation: replacing the trusted base allowlist with
            # the PR's head would make this same attack incorrectly pass.
            import ci_check
            source=inspect.getsource(check_change)
            mutated=source.replace("base+':'+ALLOWLIST", "head+':'+ALLOWLIST")
            self.assertNotEqual(source,mutated)
            namespace=dict(ci_check.__dict__)
            exec(compile(mutated,'<allowlist-guard-mutation>','exec'),namespace)
            self.assertTrue(namespace['check_change'](root,'fixture/repo',safe,head,self.binary)['passed'])
    def test_incomplete_custom_coverage_refuses_to_pass(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            revision = "a" * 40
            with patch("ci_check.git") as command, patch("ci_check.scan_git") as history:
                command.return_value.stdout = (revision + "\n").encode()
                history.return_value = ([], {"status": "completed"})
                for category in ("binaryFiles", "lfsPointers", "symlinks", "submodules"):
                    with self.subTest(category=category):
                        with patch("ci_check.scan_git_head", return_value=([], {category: 1})):
                            report = check_change(root, "fixture/repo", None, revision, self.binary)
                        self.assertTrue(report["partial"])
                        self.assertFalse(report["passed"])

    def test_credential_added_then_deleted_in_one_range_is_blocked(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            def git(*args):
                p=subprocess.run(['git','-c','commit.gpgsign=false','-c','user.name=fixture','-c','user.email=a@b.invalid',*args],cwd=root,capture_output=True,check=True)
                return p.stdout.decode().strip()
            def commit(): git('add','-A');git('commit','-m','fixture');return git('rev-parse','HEAD')
            git('init');(root/'safe.txt').write_text('safe');base=commit()
            rng=random.Random(7);key='gh'+'p_'+''.join(rng.choice(string.ascii_letters+string.digits) for _ in range(36))
            (root/'bad.env').write_text('GITHUB_TOKEN='+key);commit()
            (root/'bad.env').unlink();head=commit()
            report=check_change(root,'fixture/repo',base,head,self.binary)
            self.assertFalse(report['passed'])
            self.assertTrue(any(r['rule']=='github-pat' for r in report['findings']))
            self.assertNotIn(key,json.dumps(report))
if __name__=='__main__':unittest.main()
