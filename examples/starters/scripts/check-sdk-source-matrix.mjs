// Compare actual SDK source snapshots without installing anything or contacting a provider.
// Run from a checkout containing both git objects. The working folders and pins stay intact.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { strict as assert } from 'node:assert';
import { createMockMarketplace } from '../mock-marketplace.mjs';

const root = fileURLToPath(new URL('../../../',import.meta.url));
const invoke = promisify(execFile);
const git = (...args)=>execFileSync('git',args,{cwd:root,maxBuffer:2**22,env:{...process.env,GIT_NO_LAZY_FETCH:'1'}});
const target = new Map([
  ['1.7.1','8724c7e020f8ac5b23a9f935518b649d23de5061'],
  ['1.7.2','5da803b32db72a383003a101a0b22f77ab1f3d32']
]);
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(),'starter-parity-'));
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  /^(PATH|SystemRoot|ComSpec|PATHEXT|WINDIR|TEMP|TMP|TMPDIR)$/i.test(key)));
Object.assign(env,{HOME:sandbox,USERPROFILE:sandbox,NO_PROXY:'127.0.0.1',no_proxy:'127.0.0.1'});
const mock=createMockMarketplace();
const original = mock.server.listeners('request')[0];
let calls=[];
mock.server.removeListener('request',original);
mock.server.on('request',(req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1');
  const key=url.searchParams.get('task')||url.pathname;
  calls.push(key);
  if(key==='timeout')return; // Client should abort and never replay.
  if(url.pathname==='/api/execute' && calls.filter(x=>x===key).length===2){
    req.resume();
    res.writeHead(200,{'Content-Type':'application/json'});
    return res.end(JSON.stringify({mock:true,status:'unknown',invocation_id:'unresolved'}));
  }
  original(req,res);
});
function materialize(version,commit){
  const cwd=path.join(sandbox,version);
  const files=git('ls-tree','-r','--name-only',commit,'sdk/node','sdk/python/src/agoragentic','sdk/agent-os-cli')
    .toString().trim().split('\n');
  for(const file of files){
    let dest;
    if(/^sdk\/node\/(?:[\w-]+\.(?:js|mjs|generated\.json)|schema\/[\w.-]+\.json|package\.json)$/.test(file))dest='node_modules/agoragentic/'+file.slice(9);
    else if(/^sdk\/python\/src\/agoragentic\/[\w-]+\.py$/.test(file))dest='agoragentic/'+path.basename(file);
    else if(/^sdk\/agent-os-cli\/(?:cli\.js|package\.json)$/.test(file))dest='cli/'+path.basename(file);
    else continue;
    const local=path.join(cwd,dest);
    fs.mkdirSync(path.dirname(local),{recursive:true});
    fs.writeFileSync(local,git('show',commit+':'+file),{flag:'wx'});
  }
  const versionOf=p=>JSON.parse(fs.readFileSync(path.join(cwd,p,'package.json'))).version;
  assert.equal(versionOf('node_modules/agoragentic'),version);
  assert.equal(versionOf('cli'),'1.7.1');
  return cwd;
}
const nodeClient=`
const assert = require('node:assert/strict');
const baseUrl=process.argv[2];
const original=global.fetch;
global.fetch=(url,options)=>{
  assert.equal(new URL(url).origin,baseUrl);
  return original(url,{...options,redirect:'error'});
};
const sdk=require('agoragentic');
const options={baseUrl,apiKey:'starter_offline_key'};
(async()=>{
  const c=sdk(options);
  const found=(await c.search('echo')).map(x=>x.id);
  const noMatch=(await c.match('none',{max_cost:'0'})).matches;
  const match=(await c.match('echo',{max_cost:'0'})).matches;
  const r=await c.execute('echo',{message:'pilot'},{max_cost:0});
  const last=await c.execute('echo',{message:'ambiguous'},{max_cost:0});
  let timeout;
  try {await sdk({...options,timeout:500}).match('timeout',{max_cost:'0'});}catch(e){timeout=e.code;}
  console.log(JSON.stringify([found,noMatch,match,r.status,r.receipt.cost,r.payment_required,r.mock,last.status,timeout]));
})().catch(e=>{console.error(e); process.exitCode=1;});`;
const pythonClient=`
import sys, pathlib, json, urllib.parse
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
url, expected = sys.argv[1:]
port=urllib.parse.urlsplit(url).port
def loopback(event,args):
    if event=='socket.connect' and args[1]!=('127.0.0.1',port):
        raise RuntimeError('unexpected destination')
sys.addaudithook(loopback)
import agoragentic
assert agoragentic.__version__ == expected
def client(timeout):
    return agoragentic.Agoragentic(api_key='starter_offline_key', base_url=url, timeout=timeout)
c=client(20)
found=[x['id'] for x in c.search('echo')]
no_match=c.match('none',max_cost=0)['matches']
match=c.match('echo',max_cost=0)['matches']
r=c.execute('echo',{'message':'pilot'},max_cost=0)
last=c.execute('echo',{'message':'ambiguous'},max_cost=0)
timeout=None
try:
    client(0.5).match('timeout',max_cost=0)
except agoragentic.AgoragenticError as e:
    timeout=e.code
print(json.dumps([found,no_match,match,r['status'],r['receipt']['cost'],r['payment_required'],r['mock'],last['status'],timeout]))
`;
try{
  const url=await mock.start();
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
  for(const [version,commit] of target){
    const cwd=materialize(version,commit);
    const opts={cwd,env,timeout:45000,windowsHide:true};
    const help=await invoke(process.execPath,['cli/cli.js','--help'],opts);
    assert.match(help.stdout,/agoragentic/i);
    console.log('CLI 1.7.1 help passed with SDK '+version+' at '+commit);
    fs.writeFileSync(path.join(cwd,'test.cjs'),nodeClient);
    fs.writeFileSync(path.join(cwd,'test.py'),pythonClient);
    for(const [client,args] of [[process.execPath,['test.cjs',url]],
      [process.platform==='win32'?'python':'python3',['-I','-B','test.py',url,version]]]){
      calls=[];
      const output=await invoke(client,args,opts);
      const result=JSON.parse(output.stdout);
      assert.deepEqual(result,[['cap_starter_echo'],0,1,'success',0,false,true,'unknown','TIMEOUT']);
      assert.deepEqual(calls,['/api/capabilities','none','echo','/api/execute','/api/execute','timeout']);
      console.log(version, client===process.execPath?'Node':'Python', JSON.stringify(result), 'six loopback requests');
    }
  }
}finally{
  await mock.close();
  fs.rmSync(sandbox,{recursive:true,force:true});
}
