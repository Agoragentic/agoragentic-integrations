#!/usr/bin/env python3
"""Local-only detection; output contains locations and value digests only."""
from __future__ import annotations
import argparse, hashlib, json, os, re, subprocess, sys
from array import array
from bisect import bisect_left
from collections import defaultdict, deque
from pathlib import Path

MAX_FILE = 8 * 1024 * 1024
EVM = re.compile(r"\b0x[0-9a-fA-F]{40}\b")
BASE58 = re.compile(r"\b[1-9A-HJ-NP-Za-km-z]{26,52}\b")
BECH32 = re.compile(r"\b(?:bc1|tb1)[ac-hj-np-z02-9]{11,87}\b", re.I)
ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
PEM_MARKER = re.compile(r"-----(BEGIN|END) ((?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY)-----")
LFS_VERSION = b"version https://git-lfs.github.com/spec/v1"
UNSUPPORTED_COVERAGE = ("errors", "binaryFiles", "lfsPointers", "oversizeFiles", "symlinks", "submodules")
ASSIGN = re.compile(r"""(?im)["']?([A-Za-z_][\w.-]*)["']?\s*[:=]\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;#{}\r\n]+))""")
SENSITIVE_NAME = re.compile(r"(?i)(?:api[_-]?key|secret|token|password|passwd|private[_-]?key|mnemonic|seed[_-]?phrase)")
PLACEHOLDER = re.compile(r"(?i)^(?:|null|none|undefined|true|false|redacted|changeme|your[_-].*|example.*|placeholder.*|test|dummy)$")
CRYPTO_CONTEXT = re.compile(r"(?i)solana|wallet|address|recipient|treasury|pay[_-]?to|public[_-]?key|base58")

def fingerprint(value):
    return "sha256:" + hashlib.sha256(value.encode("utf-8", "surrogatepass")).hexdigest()

def finding(repo, path, line, rule, severity, value):
    return {"repo":repo,"path":path.replace("\\","/"),"line":line,"rule":rule,"severity":severity,"fingerprint":fingerprint(value)}

def has_partial_coverage(coverage):
    return any(coverage.get(key, 0) for key in UNSUPPORTED_COVERAGE)


def pem_blocks(text):
    # Index closing markers once instead of rescanning the body for each header.
    endings = defaultdict(deque)
    for marker in PEM_MARKER.finditer(text):
        if marker[1] == "END":
            endings[marker[2]].append((marker.start(), marker.end()))
    consumed_end = 0
    for marker in PEM_MARKER.finditer(text):
        if marker[1] != "BEGIN" or marker.start() < consumed_end:
            continue
        matching = endings[marker[2]]
        while matching and matching[0][0] < marker.end():
            matching.popleft()
        if matching:
            _, consumed_end = matching.popleft()
            yield marker.start(), text[marker.start():consumed_end]


def is_lfs_pointer(blob):
    return blob.startswith((LFS_VERSION + b"\n", LFS_VERSION + b"\r\n")) or blob == LFS_VERSION

def decode58(value):
    number = 0
    for char in value:
        number = number*58+ALPHABET.index(char)
    return b"\0"*(len(value)-len(value.lstrip("1"))) + (number.to_bytes((number.bit_length()+7)//8,"big") if number else b"")

def base58check(value):
    decoded = decode58(value)
    return decoded[:-4] if len(decoded)>=5 and hashlib.sha256(hashlib.sha256(decoded[:-4]).digest()).digest()[:4]==decoded[-4:] else None

def valid_bech32(value):
    if value != value.lower() and value != value.upper(): return False
    value = value.lower()
    hrp,data = value.rsplit("1",1)
    if hrp not in ("bc","tb") or len(value)>90 or len(data)<7: return False
    try: values = ["qpzry9x8gf2tvdw0s3jn54khce6mua7l".index(c) for c in data]
    except ValueError: return False
    chk = 1
    for part in [ord(c)>>5 for c in hrp]+[0]+[ord(c)&31 for c in hrp]+values:
        high=chk>>25
        chk=((chk&0x1ffffff)<<5)^part
        for i,generator in enumerate((0x3b6a57b2,0x26508e6d,0x1ea119fa,0x3d4233dd,0x2a1462b3)):
            if (high>>i)&1: chk ^= generator
    version=values[0]
    if version>16 or chk != (1 if version==0 else 0x2bc830a3): return False
    bits=acc=0
    program=[]
    for part in values[1:-6]:
        acc=(acc<<5)|part
        bits+=5
        while bits>=8:
            bits-=8
            program.append((acc>>bits)&255)
    return bits<5 and not ((acc<<(8-bits))&255) and 2<=len(program)<=40 and (version!=0 or len(program) in (20,32))

def literal(value):
    return not PLACEHOLDER.fullmatch(value.strip()) and not value.startswith(("$","<","process.env","os.environ","env.","secrets.","{{"))

def scan_text(text: str, path: str, repo: str) -> list[dict]:
    rows=[]
    newlines = array("I", (m.start() for m in re.finditer("\n", text)))

    def line_at(offset):
        return bisect_left(newlines, offset) + 1

    for offset, value in pem_blocks(text):
        rows.append(finding(repo,path,line_at(offset),"private-key-pem","high",value))
    for m in ASSIGN.finditer(text):
        key=m.group(1)
        value=next((v for v in m.groups()[1:] if v is not None),"").strip()
        if not SENSITIVE_NAME.search(key) or not literal(value): continue
        line=line_at(m.start())
        if re.search(r"(?i)private[_-]?key|secret[_-]?key",key) and re.fullmatch(r"(?:0x)?[0-9a-fA-F]{64}",value):
            rows.append(finding(repo,path,line,"private-key-hex-candidate","high",value))
        elif re.search(r"(?i)mnemonic|seed[_-]?phrase",key) and len(value.split()) in (12,15,18,21,24) and all(re.fullmatch("[a-z]+",w) for w in value.split()):
            rows.append(finding(repo,path,line,"wallet-seed-phrase-candidate","high",value))
        elif len(value)>=12:
            rows.append(finding(repo,path,line,"literal-sensitive-assignment","medium",value))
    for m in EVM.finditer(text):
        rows.append(finding(repo,path,line_at(m.start()),"public-wallet-address-evm","info",m.group()))
    for m in BECH32.finditer(text):
        if valid_bech32(m.group()):
            rows.append(finding(repo,path,line_at(m.start()),"public-wallet-address-btc","info",m.group()))
    context_end = -1
    contextual = False
    for m in BASE58.finditer(text):
        value=m.group()
        payload=base58check(value)
        if payload and len(payload)==21 and payload[0] in (0,5,111,196):
            rows.append(finding(repo,path,line_at(m.start()),"public-wallet-address-btc","info",value))
        elif payload and payload[0] in (128,239) and (len(payload)==33 or (len(payload)==34 and payload[-1]==1)):
            rows.append(finding(repo,path,line_at(m.start()),"wallet-private-key-wif","high",value))
        elif len(decode58(value))==32:
            if m.start() >= context_end:
                left = text.rfind("\n", 0, m.start()) + 1
                right = text.find("\n", m.end())
                context_end = right if right >= 0 else len(text)
                contextual = bool(CRYPTO_CONTEXT.search(text, left, context_end))
            if contextual:
                rows.append(finding(repo,path,line_at(m.start()),"public-wallet-address-solana-candidate","info",value))
    return rows

def allowlisted(item,entries):
    return any(all(e.get(k)==item.get(k) for k in ("repo","path","rule","fingerprint")) and isinstance(e.get("reason"),str) and e["reason"].strip() for e in entries)

def scan_files(root,repo):
    rows=[]
    coverage={"scope":"working-tree","textFiles":0,"binaryFiles":0,"lfsPointers":0,"oversizeFiles":0,"symlinks":0,"errors":0,"maxFileBytes":MAX_FILE}
    root=root.resolve()
    for directory,dirs,files in os.walk(root,followlinks=False):
        dirs[:]=[d for d in dirs if d!=".git" and not (Path(directory)/d).is_symlink() and not getattr(Path(directory)/d,"is_junction",lambda:False)()]
        for name in files:
            file=Path(directory)/name
            try:
                if file.is_symlink() or not file.resolve().is_relative_to(root):
                    coverage["symlinks"]+=1
                    continue
                if file.stat().st_size>MAX_FILE:
                    coverage["oversizeFiles"]+=1
                    continue
                blob=file.read_bytes()
                if b"\0" in blob:
                    coverage["binaryFiles"]+=1
                    continue
                if is_lfs_pointer(blob):
                    coverage["lfsPointers"] += 1
                    continue
                text=blob.decode("utf-8")
                coverage["textFiles"]+=1
                rows.extend(scan_text(text,file.relative_to(root).as_posix(),repo))
            except UnicodeDecodeError: coverage["binaryFiles"]+=1
            except OSError: coverage["errors"]+=1
    return rows,coverage

def git_command(root,*args):
    return subprocess.run(["git","-c","core.quotePath=false","-C",str(root),*args],capture_output=True,check=True,timeout=120)

def scan_git_head(root,repo,revision="HEAD",paths=None,*,archives=None):
    rows=[]
    coverage={"scope":"default-branch-HEAD","revision":None,"textFiles":0,"binaryFiles":0,"lfsPointers":0,"oversizeFiles":0,"symlinks":0,"submodules":0,"errors":0,"maxFileBytes":MAX_FILE}
    coverage["revision"]=git_command(root,"rev-parse","--verify",revision).stdout.decode().strip()
    entries=git_command(root,"ls-tree","-r","-z","-l",revision).stdout.split(b"\0")
    child=subprocess.Popen(["git","-C",str(root),"cat-file","--batch"],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
    try:
        for record in entries:
            if not record: continue
            header,filename=record.split(b"\t",1)
            if paths is not None and filename.decode("utf-8","replace") not in paths: continue
            mode,kind,oid,size=header.split()
            if kind!=b"blob":
                coverage["submodules"]+=1
                continue
            if mode==b"120000":
                coverage["symlinks"]+=1
                continue
            if int(size)>MAX_FILE:
                coverage["oversizeFiles"]+=1
                continue
            child.stdin.write(oid+b"\n")
            child.stdin.flush()
            reply=child.stdout.readline().split()
            if len(reply)!=3 or reply[1]!=b"blob": raise RuntimeError("Git object read failed")
            blob=child.stdout.read(int(reply[2]))
            if child.stdout.read(1)!=b"\n": raise RuntimeError("Git object stream incomplete")
            if archives is not None and filename.lower().endswith(b".tgz"):
                rows.extend(archives.inspect(filename.decode("utf-8"),oid,blob))
                coverage["packageArchives"]=coverage.get("packageArchives",0)+1
                continue
            if b"\0" in blob:
                coverage["binaryFiles"]+=1
                continue
            if is_lfs_pointer(blob):
                coverage["lfsPointers"] += 1
                continue
            try: text=blob.decode("utf-8")
            except UnicodeDecodeError:
                coverage["binaryFiles"]+=1
                continue
            coverage["textFiles"]+=1
            rows.extend(scan_text(text,filename.decode("utf-8","replace"),repo))
    finally:
        child.stdin.close()
        child.stdout.close()
        try: child.wait(timeout=30)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(timeout=5)
    return rows,coverage

def deduplicate(rows):
    return list({tuple(r.get(k) for k in ("repo","path","line","rule","fingerprint","commit")):r for r in rows}.values())

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--repo-root",required=True,type=Path)
    ap.add_argument("--repo",required=True)
    ap.add_argument("--output",required=True,type=Path)
    ap.add_argument("--allowlist",type=Path)
    ap.add_argument("--gitleaks",type=Path)
    ap.add_argument("--gitleaks-pins",type=Path)
    ap.add_argument("--skip-gitleaks",action="store_true")
    ap.add_argument("--check",action="store_true")
    ap.add_argument("--fail-wallets",action="store_true")
    a=ap.parse_args()
    root=a.repo_root.resolve()
    if not root.is_dir(): raise SystemExit("Repository directory does not exist")
    entries=json.loads(a.allowlist.read_text(encoding="utf-8")) if a.allowlist else []
    if isinstance(entries,dict): entries=entries.get("entries",[])
    if not isinstance(entries,list) or any(not isinstance(e,dict) for e in entries): raise SystemExit("Invalid allowlist")
    is_git=(root/".git").exists() or ((root/"HEAD").is_file() and (root/"objects").is_dir())
    rows,coverage=scan_git_head(root,a.repo) if is_git else scan_files(root,a.repo)
    tool_coverage={"status":"not-run","reason":"explicitly-skipped"}
    if not a.skip_gitleaks:
        from gitleaks_runtime import ensure_gitleaks,scan_git,scan_directory
        binary=a.gitleaks or ensure_gitleaks(Path(__file__).parent/".cache"/"gitleaks")
        detected,tool_coverage=(scan_git if is_git else scan_directory)(binary,root,a.repo)
        rows.extend(detected)
    rows=deduplicate(rows)
    suppressed=[r for r in rows if allowlisted(r,entries)]
    rows=[r for r in rows if not allowlisted(r,entries)]
    rows.sort(key=lambda r:(r["path"],r["line"],r["rule"],r["fingerprint"]))
    partial=a.skip_gitleaks or has_partial_coverage(coverage) or tool_coverage.get("status")!="completed"
    result={"schema":"agoragentic.repo-exposure.v2","repo":a.repo,"readOnly":True,"partial":partial,"coverage":{"customRules":coverage,"gitleaks":tool_coverage},"counts":{"findings":len(rows),"bySeverity":{s:sum(r["severity"]==s for r in rows) for s in ("high","medium","low","info")}},"findings":rows,"allowlisted":len(suppressed)}
    a.output.parent.mkdir(parents=True,exist_ok=True)
    a.output.write_text(json.dumps(result,indent=2)+"\n",encoding="utf-8")
    if a.check and partial: return 3
    return 2 if a.check and any(r["severity"]=="high" or (a.fail_wallets and r["rule"].startswith("public-wallet")) for r in rows) else 0

if __name__=="__main__":
    try: sys.exit(main())
    except Exception as exc:
        print(json.dumps({"ok":False,"errorType":type(exc).__name__,"message":"Audit incomplete; no raw tool output emitted"}),file=sys.stderr)
        sys.exit(3)
