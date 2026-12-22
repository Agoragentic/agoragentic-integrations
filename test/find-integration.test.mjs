import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const manifest=JSON.parse(fs.readFileSync(new URL('../integrations.json',import.meta.url)));
const script=new URL('../scripts/find-integration.mjs',import.meta.url);
const cli=(...args)=>execFileSync(process.execPath,[fileURLToPath(script),...args],{encoding:'utf8'});
test('offline directory exposes the full catalog with explicit unknowns',async()=>{
  const rows=JSON.parse(cli('--json'));
  assert.deepEqual(rows.map(r=>r.id),manifest.integrations.map(r=>r.id));
  for (const r of rows) {
    for (const k of ['artifact','testLevel','version','hostVersion','transport','availability','docs','paid'])assert.ok(r[k],r.id+' '+k);
    assert.ok(r.tasks.length);
    assert.ok('lastTest' in r);
    if (['static','unknown'].includes(r.testLevel)) assert.equal(r.lastTest,null);
    assert.equal(r.paid,'unverified');
    assert.ok(!('install' in r || 'execute' in r));
  }
});
test('task and query filters separate protocols, n8n and advisory evidence',async()=>{
  const rows=JSON.parse(cli('--task','automate','--query','N8N','--json'));
  assert.equal(rows.length,1); assert.equal(rows[0].artifact,'Community node');
  assert.equal(rows[0].testLevel,'static'); assert.ok(rows[0].lastInspection); assert.equal(rows[0].lastTest,null);
  assert.equal(rows[0].version,JSON.parse(fs.readFileSync(new URL('../n8n/package.json',import.meta.url))).version);
  const {catalog,directory}=await import(script);
  assert.equal(catalog({query:'nullclear',task:'inspect'})[0].artifact,'Advisory adapter');
  assert.match(catalog({query:'ard-profile'})[0].artifact,/metadata/);
  assert.equal(catalog({query:'harness-core'})[0].testLevel,'local');
  assert.equal(catalog({query:'agent-client-protocol'})[0].transport,'stdio');
  assert.match(catalog({query:'a2a'})[0].artifact,/Agent2Agent/);
  assert.match(cli('--help'),/Model Context Protocol.*\nAgent Client Protocol.*\nAgoragentic Commerce Draft.*\nVirtuals ACP/);
  assert.throws(()=>directory(manifest,{task:'missing'}),/Pick a task/);
  assert.throws(()=>directory({integrations:[manifest.integrations[0],manifest.integrations[0]]}),/duplicate/);
});
test('unknown and paused cannot be converted to a paid action', async()=>{
  const {catalog}=await import(script);
  for(const market of ['paused','available',undefined]){
    const rows=catalog({market});
    assert.ok(rows.every(r=>r.paid===(market==='paused'?'paused':'unverified')));
    assert.doesNotMatch(JSON.stringify(rows),/"(install|execute|fund|invoke|next_action)":/);
  }
});
