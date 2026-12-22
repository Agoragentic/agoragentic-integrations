"""Read-only checks for newly introduced credentials and wallet addresses."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from repo_exposure_checker import scan_git_head, allowlisted, deduplicate, has_partial_coverage
from gitleaks_runtime import ensure_gitleaks, scan_git
from archive_coverage import ArchiveScan

ROOT=Path(__file__).resolve().parent
ALLOWLIST='.agoragentic/exposure-allowlist.json'

def git(root,*args,check=True):
    result=subprocess.run(['git','-C',str(root),*args],capture_output=True,timeout=60)
    if check and result.returncode: raise RuntimeError('Git source identity unavailable')
    return result

def check_change(root,repo,base,head,binary):
    if not re.fullmatch('[0-9a-f]{40}',head or ''): raise ValueError('Full immutable head SHA required')
    if base and not re.fullmatch('[0-9a-f]{40}',base): raise ValueError('Invalid base SHA')
    if base=='0'*40: base=None
    if git(root,'rev-parse','--verify',head).stdout.decode().strip()!=head: raise RuntimeError('Head revision not available')
    packages=ArchiveScan(binary,repo)
    if base:
        git(root,'rev-parse','--verify',base)
        changed={p.decode('utf-8') for p in git(root,'diff','--no-renames','--name-only','-z','--no-ext-diff','--no-textconv','--diff-filter=ACMRT',base,head).stdout.split(b'\0') if p}
        current,coverage=scan_git_head(root,repo,head,changed,archives=packages)
        current.extend(packages.history(root,base,head))
        # A restored or deleted archive can disappear from the final diff.
        # Compare every scanned version against the same path at the base.
        baseline_paths=changed | packages.scanned_paths
        before,base_coverage=scan_git_head(root,repo,base,baseline_paths,archives=packages)
    else:
        changed=None
        before=[]
        base_coverage={}
        current,coverage=scan_git_head(root,repo,head,changed)
    identities={tuple(r[k] for k in ('path','rule','fingerprint')) for r in before}
    introduced=[r for r in current if tuple(r[k] for k in ('path','rule','fingerprint')) not in identities]
    secrets,history=scan_git(binary,root,repo,base+'..'+head if base else None)
    allow=[]
    # Only the previous/base revision can suppress findings. A pull request
    # cannot approve its own address or credential by editing the allowlist.
    if base:
        raw=git(root,'show',base+':'+ALLOWLIST,check=False)
        if raw.returncode==0:
            if len(raw.stdout)>1024*1024: raise ValueError('Allowlist is oversized')
            allow=json.loads(raw.stdout)
            if isinstance(allow,dict): allow=allow.get('entries',[])
            if not isinstance(allow,list) or any(not isinstance(r,dict) for r in allow): raise ValueError('Invalid allowlist')
    all_rows=deduplicate(introduced+secrets)
    rows=[r for r in all_rows if not allowlisted(r,allow)]
    partial=has_partial_coverage(coverage) or has_partial_coverage(base_coverage)
    blockers=[r for r in rows if r['severity']=='high' or r['rule'].startswith('public-wallet')]
    return {'schema':'agoragentic.exposure-change.v1','repo':repo,'base':base,'head':head,'partial':partial,'coverage':{'customRules':coverage,'base':base_coverage,'archives':packages.counts,'history':history},'counts':{'findings':len(rows),'blocking':len(blockers),'allowlisted':len(all_rows)-len(rows)},'findings':rows,'passed':not partial and not blockers}

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--root',type=Path,default=Path.cwd())
    parser.add_argument('--repo',default=os.environ.get('GITHUB_REPOSITORY'),required=not bool(os.environ.get('GITHUB_REPOSITORY')))
    parser.add_argument('--base',default=os.environ.get('EXPOSURE_BASE_SHA',''))
    parser.add_argument('--head',default=os.environ.get('EXPOSURE_HEAD_SHA',''))
    parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args()
    binary=ensure_gitleaks(Path(os.environ.get('RUNNER_TEMP',str(ROOT/'.cache')))/'agoragentic-gitleaks')
    result=check_change(args.root,args.repo,args.base,args.head,binary)
    args.output.parent.mkdir(parents=True,exist_ok=True)
    args.output.write_text(json.dumps(result,indent=2)+'\n',encoding='utf-8')
    # JSON escaping prevents source-controlled filenames from injecting log commands.
    print(json.dumps({'repo':args.repo,'passed':result['passed'],'partial':result['partial'],'archives':result['coverage']['archives'],'counts':result['counts'],'findings':result['findings'][:100],'truncated':len(result['findings'])>100}))
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'],'a',encoding='utf-8') as out:
            out.write('### Repository exposure check\n\n'+str(result['counts']['blocking'])+' findings need review. Public wallet addresses are review items, not secret keys. Values are redacted. See the structured job log for locations.\n')
    return 0 if result['passed'] else 3 if result['partial'] else 2

if __name__=='__main__':
    try: sys.exit(main())
    except Exception as exc:
        print(json.dumps({'passed':False,'errorType':type(exc).__name__,'message':'Check incomplete; raw output withheld'}))
        sys.exit(3)
