"""Official Gitleaks CLI with trusted rules, in-memory reports and redacted output."""
from __future__ import annotations
import hashlib, io, json, os, platform, re, subprocess, tarfile, urllib.request, zipfile
from pathlib import Path

ROOT=Path(__file__).resolve().parent
PINS=ROOT/"gitleaks_pins.json"
RULES=ROOT/"gitleaks.trusted.toml"
IGNORE=ROOT/"gitleaks.emptyignore"
LEAK_EXIT=19

def _asset(pins=PINS):
    data=json.loads(Path(pins).read_text())
    if platform.machine().lower() not in ("amd64","x86_64"): raise RuntimeError("Unsupported scanner architecture")
    key="windows_x64" if os.name=="nt" else "linux_x64" if platform.system()=="Linux" else None
    if key is None: raise RuntimeError("Unsupported scanner platform")
    return data,data["assets"][key]

def _download_member(asset):
    with urllib.request.urlopen(asset["url"],timeout=120) as source:
        archive=source.read(64*1024*1024+1)
    if len(archive)>64*1024*1024 or hashlib.sha256(archive).hexdigest()!=asset["sha256"]:
        raise RuntimeError("Official Gitleaks archive verification failed")
    filename="gitleaks.exe" if asset["url"].endswith(".zip") else "gitleaks"
    if filename.endswith(".exe"):
        with zipfile.ZipFile(io.BytesIO(archive)) as package: binary=package.read(filename)
    else:
        with tarfile.open(fileobj=io.BytesIO(archive)) as package:
            item=package.getmember(filename)
            if not item.isfile() or item.size>64*1024*1024: raise RuntimeError("Invalid Gitleaks archive member")
            binary=package.extractfile(item).read()
    if hashlib.sha256(binary).hexdigest()!=asset["binarySha256"]:
        raise RuntimeError("Official Gitleaks executable verification failed")
    return binary

def verify_gitleaks(binary,pins=PINS):
    data,asset=_asset(pins)
    if hashlib.sha256(Path(binary).read_bytes()).hexdigest()!=asset["binarySha256"]:
        raise RuntimeError("Gitleaks binary differs from official pin")
    return {"release":data["release"],"binarySha256":asset["binarySha256"],"archiveSha256":asset["sha256"]}

def ensure_gitleaks(cache_dir,pins=PINS):
    cache=Path(cache_dir)
    cache.mkdir(parents=True,exist_ok=True)
    data,asset=_asset(pins)
    target=cache/("gitleaks.exe" if os.name=="nt" else "gitleaks")
    if target.exists():
        verify_gitleaks(target,pins)
        return target
    raw=_download_member(asset)
    target.write_bytes(raw)
    target.chmod(0o755)
    verify_gitleaks(target,pins)
    return target

def _redacted(raw,repo,override_path=None):
    try: data=json.loads(raw)
    except (ValueError,UnicodeError): raise RuntimeError("Gitleaks did not produce a complete JSON report")
    if not isinstance(data,list): raise RuntimeError("Invalid Gitleaks report schema")
    rows=[]
    for item in data:
        value=item.get("Secret")
        if not isinstance(value,str) or not value: raise RuntimeError("Gitleaks finding has no value identity")
        row={"repo":repo,"path":override_path or str(item.get("File","")).replace("\\","/"),"line":int(item.get("StartLine",0)),"rule":str(item.get("RuleID","unknown")),"severity":"high","fingerprint":"sha256:"+hashlib.sha256(value.encode()).hexdigest()}
        if item.get("Commit"): row["commit"]=str(item["Commit"])
        rows.append(row)
    return rows

def _run(binary,args,repo,root=None,input_text=None,override_path=None,timeout=1200):
    tool=verify_gitleaks(binary)
    env={k:v for k,v in os.environ.items() if not k.startswith(("GITLEAKS_","GIT_CONFIG_")) and k not in ("GIT_DIR","GIT_WORK_TREE","GIT_INDEX_FILE","GIT_OBJECT_DIRECTORY","GIT_ALTERNATE_OBJECT_DIRECTORIES")}
    env.update({"GIT_TERMINAL_PROMPT":"0","GCM_INTERACTIVE":"Never"})
    if root and (Path(root)/"HEAD").is_file() and not (Path(root)/".git").exists(): env["GIT_DIR"]=str(Path(root).resolve())
    cmd=[str(Path(binary).resolve()),*args,"--config",str(RULES),"--gitleaks-ignore-path",str(IGNORE),"--ignore-gitleaks-allow","--report-format","json","--report-path","-","--exit-code",str(LEAK_EXIT),"--no-banner","--no-color","--log-level","error","--timeout",str(timeout-5)]
    try:
        process=subprocess.run(cmd,cwd=root,env=env,input=input_text.encode() if input_text is not None else None,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=timeout,check=False,**({"creationflags":subprocess.CREATE_NO_WINDOW} if os.name=="nt" else {}))
    except (OSError,subprocess.TimeoutExpired): raise RuntimeError("Gitleaks scan unavailable or timed out")
    if process.returncode not in (0,LEAK_EXIT): raise RuntimeError("Gitleaks scan failed; raw output withheld")
    if process.stderr.strip(): raise RuntimeError("Gitleaks reported an error; raw output withheld")
    rows=_redacted(process.stdout,repo,override_path)
    return rows,{"status":"completed","rawRetained":False,"tool":tool,"rules":"trusted-builtins","repositorySuppressionsIgnored":True,"exitCode":process.returncode}

def scan_git(binary,root,repo,commit_range=None):
    # Gitleaks can emit an empty report for a non-repository; qualify the Git
    # source separately so an inaccessible history never becomes a clean scan.
    for args, expected in ((["rev-parse","--is-shallow-repository"], b"false"),(["rev-parse","--verify","HEAD"], None)):
        checked=subprocess.run(["git","-C",str(root),*args],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=30)
        if checked.returncode or (expected is not None and checked.stdout.strip()!=expected):
            raise RuntimeError("Full Git history is unavailable")
    if commit_range is not None and not re.fullmatch(r"[0-9a-f]{40}\.\.[0-9a-f]{40}",commit_range):
        raise RuntimeError("Invalid Git range")
    selection=commit_range or "--all"
    rows,coverage=_run(binary,["git","--log-opts="+selection+" --full-history --no-ext-diff --no-textconv"],repo,root=root)
    coverage.update(mode="git",allRefs=commit_range is None,fullHistory=True,scope=commit_range or "all fetched refs")
    return rows,coverage

def scan_directory(binary,root,repo):
    rows,coverage=_run(binary,["dir",str(Path(root).resolve())],repo)
    coverage["mode"]="dir"
    return rows,coverage

def scan_string(binary,text,repo,path="stdin"):
    rows,coverage=_run(binary,["stdin"],repo,input_text=text,override_path=path)
    coverage["mode"]="stdin"
    return rows,coverage
