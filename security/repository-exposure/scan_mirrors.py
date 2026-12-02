"""Run the qualified detector against acquired mirrors; never execute source."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
from pathlib import Path
import subprocess
import sys
from audit_repositories import save, now, REPO_NAME
from gitleaks_runtime import ensure_gitleaks

ROOT=Path(__file__).resolve().parent

def scan(item, output, binary):
    name=item['repo']
    if not isinstance(name,str) or not REPO_NAME.fullmatch(name):
        raise ValueError('Unexpected repository identity')
    mirror=Path(item['mirror'])
    expected=(output/'mirrors'/(name.replace('/','__')+'.git')).resolve()
    if mirror.is_symlink() or mirror.resolve()!=expected or expected.parent!=(output/'mirrors').resolve():
        raise ValueError('Acquisition mirror is outside its owner directory')
    result={'repo':name,'head':item.get('head'),'acquisition':item['status'],'startedAt':now()}
    if item['status']=='empty':
        result.update(status='empty-repository',findings=0)
    elif item['status']!='ready':
        result.update(status='unavailable')
    else:
        report=output/'content'/(name.replace('/','__')+'.json')
        try:
            process=subprocess.run([sys.executable,str(ROOT/'repo_exposure_checker.py'),'--repo-root',item['mirror'],'--repo',name,'--gitleaks',str(binary),'--output',str(report)],capture_output=True,timeout=1500)
            if process.returncode:
                result.update(status='failed',exitCode=process.returncode)
            else:
                data=json.loads(report.read_text(encoding='utf-8'))
                if data['coverage']['customRules']['revision']!=item.get('head'):
                    raise ValueError('Mirror HEAD changed during audit')
                result.update(status='partial' if data['partial'] else 'completed',counts=data['counts'],report=str(report))
        except (subprocess.TimeoutExpired,OSError,ValueError):
            result.update(status='failed',reason='timeout-or-incomplete-report')
    result['finishedAt']=now()
    save(output/'scan-status'/(name.replace('/','__')+'.json'),result)
    print(json.dumps(result),flush=True)
    return result

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--workers',type=int,default=2,choices=range(1,4))
    args=parser.parse_args()
    binary=ensure_gitleaks(ROOT/'.cache'/'qualified')
    acquired=json.loads((args.output/'acquisitions.json').read_text())['results']
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        jobs=[pool.submit(scan,item,args.output,binary) for item in acquired]
        results=[future.result() for future in as_completed(jobs)]
    save(args.output/'content-summary.json',{'finishedAt':now(),'results':results,'coverage':{'repositories':len(results),'completed':sum(r['status']=='completed' for r in results),'empty':sum(r['status']=='empty-repository' for r in results),'failed':sum(r['status'] in ('failed','unavailable','partial') for r in results)}})
    return int(any(r['status'] in ('failed','unavailable','partial') for r in results))*3

if __name__=='__main__':sys.exit(main())
