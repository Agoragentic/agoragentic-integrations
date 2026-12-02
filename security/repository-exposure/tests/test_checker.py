import json, subprocess, sys, tempfile, unittest
from pathlib import Path
from repo_exposure_checker import scan_text,allowlisted,scan_files,base58check,has_partial_coverage
ROOT=Path(__file__).parents[1]
class CheckerTests(unittest.TestCase):
    def test_key_change_cannot_reuse_an_allowlist_entry(self):
        first=scan_text('MY_API_KEY="literal-A-credential"',"settings.json","owner/repo")[0]
        entry={**first,"reason":"reviewed exact fixture"}
        second=scan_text('MY_API_KEY="literal-B-credential"',"settings.json","owner/repo")[0]
        self.assertTrue(allowlisted(first,[entry]))
        self.assertFalse(allowlisted(second,[entry]))
        self.assertFalse(allowlisted({**first,"repo":"other/repo"},[entry]))
        self.assertNotIn("credential",json.dumps(first))
    def test_private_key_seed_and_public_wallet_have_distinct_risk(self):
        private="0123456789abcdef"*4
        wallet="0x"+"1"*40
        seed=" ".join(["alpha"]*12)
        rows=scan_text(json.dumps({"private_key":private,"mnemonic":seed,"wallet":wallet}),"wallet.json","owner/repo")
        self.assertTrue(any(r["rule"]=="private-key-hex-candidate" and r["severity"]=="high" for r in rows))
        self.assertTrue(any(r["rule"]=="wallet-seed-phrase-candidate" for r in rows))
        self.assertTrue(any(r["rule"]=="public-wallet-address-evm" and r["severity"]=="info" for r in rows))
        self.assertNotIn(private,json.dumps(rows));self.assertNotIn(wallet,json.dumps(rows));self.assertNotIn(seed,json.dumps(rows))
    def test_pem_fingerprint_is_value_bound(self):
        head="-----BEGIN "+"PRIVATE KEY-----"
        tail="-----END "+"PRIVATE KEY-----"
        a=scan_text(head+"\nAAAA\n"+tail,"key.pem","owner/repo")[0]
        b=scan_text(head+"\nBBBB\n"+tail,"key.pem","owner/repo")[0]
        self.assertNotEqual(a["fingerprint"],b["fingerprint"])
    def test_pem_reports_the_complete_block_and_its_line(self):
        header = "-----BEGIN " + "PRIVATE KEY-----"
        footer = "-----END " + "PRIVATE KEY-----"
        block = "\n".join([header, "inert fixture", footer])
        report = scan_text("comment only\n" + block + "\n" + header, "fixture.pem", "fixture/repo")
        pem = [row for row in report if row["rule"] == "private-key-pem"]
        self.assertEqual(len(pem), 1)
        self.assertEqual(pem[0]["line"], 2)
        self.assertNotIn("inert fixture", json.dumps(pem))

    def test_references_and_nonaddress_hashes_are_not_wallets(self):
        self.assertFalse(scan_text('API_KEY="'+ '$' +'{{ secrets.KEY }}"\nAPI_TOKEN=process.env.TOKEN',"x.env","o/r"))
        self.assertFalse(scan_text('version_hash="'+"a"*40+'"',"x.json","o/r"))
        self.assertIsNone(base58check("3"+"a"*32))
    def test_partial_mode_cannot_pass_ci(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)/"repo";root.mkdir()
            (root/"a.txt").write_text("safe")
            (root/"b.bin").write_bytes(b"\0abc")
            rows,cov=scan_files(root,"fixture/repo")
            self.assertEqual(cov["binaryFiles"],1)
            self.assertTrue(has_partial_coverage(cov))
            out=Path(d)/"out.json"
            proc=subprocess.run([sys.executable,str(ROOT/"repo_exposure_checker.py"),"--repo-root",str(root),"--repo","fixture/repo","--output",str(out),"--skip-gitleaks","--check"],capture_output=True)
            self.assertEqual(proc.returncode,3)
            self.assertTrue(json.loads(out.read_text())["partial"])
if __name__=="__main__":unittest.main()
